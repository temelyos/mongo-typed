# mongo-typed

TypeScript utility types for building strongly-typed MongoDB filters, updates, and aggregation pipelines — without adding dependencies.

## Overview

`mongo-typed` provides type-safe MongoDB-style query, update, and aggregation utilities in TypeScript. It is designed to assist with building fully-typed data layers or services that interact with MongoDB-like syntax, without relying on external libraries or runtime packages.

Whether you're working with an actual MongoDB database or implementing similar patterns in your application logic, `mongo-typed` gives you strong typing for common Mongo operations like filters, updates, and aggregation pipelines.

## Features

- Fully typed **filter** support (including `$and`, `$or`, `$in`, `$elemMatch`, etc.)
- Strongly typed **update** operations (e.g., `$set`, `$inc`, `$unset`, etc.)
- Fluent **aggregation pipeline** builder with schema tracking across stages
- Fluent **find** and **findById** builders with type-safe projections
- No dependencies — pure TypeScript
- Helps catch invalid Mongo-like queries at compile time

## Installation

```bash
pnpm add mongo-typed
# or
npm install mongo-typed
# or
yarn add mongo-typed
```

## Entries

| Import | Holds | Where |
|---|---|---|
| `mongo-typed` | the types (`Filter`, `Update`, pipelines, `Expr`, BSON types, JSON Schema) and their small helpers: the pipeline and find builders | client and server |
| `mongo-typed/clauses` | the clause library: parsers, trees, queries, transforms, `serialize` (see Clauses) | server only |
| `mongo-typed/clauses/zod` | `filterCodec`, `modelClauses` and `pathSpace`, the clause library read by a Zod model | server only |
| `mongo-typed/testing` | fast-check arbitraries and differential helpers for the clause library | specs |

The root entry reaches no clause code at run time, so a browser bundle importing the types and builders stays a few
KB. The clause library is a full parser of MongoDB's grammars, about 155 KB minified (47 KB gzipped) whole: it belongs
where clauses are checked, on the server, and importing the root never pulls it in.

## Usage

### Filter

```ts
import { Filter } from 'mongo-typed';

type User = {
  _id: string;
  email: string;
  age: number;
  roles: string[];
};

const query: Filter<User> = {
  age: { $gte: 18 },
  roles: { $in: ['admin', 'user'] },
  $or: [
    { email: /@example\.com$/ },
    { email: { $exists: false } }
  ]
};
```

### Update

```ts
import { Update } from 'mongo-typed';

const update: Update<User> = {
  $set: {
    email: 'new@email.com'
  },
  $inc: {
    age: 1
  },
  $unset: {
    roles: true
  }
};
```

### Aggregation Pipeline

The `pipeline()` function returns a fluent builder that tracks the document schema as it flows through each stage. The output type updates automatically — `$group` reshapes the schema, `$unwind` flattens arrays, `$project` picks or excludes fields, and so on.

```ts
import { pipeline } from 'mongo-typed';

type User = {
  _id: string;
  department: string;
  salary: number;
  active: boolean;
};

const stages = pipeline<User>()
  .match({ active: true })
  .group({ _id: '$department', headcount: { $sum: 1 } })
  .sort({ headcount: -1 })
  .build();
// stages: [{ $match: ... }, { $group: ... }, { $sort: ... }]
```

Supported stages: `$addFields`, `$count`, `$facet`, `$group`, `$limit`, `$lookup`, `$match`, `$merge`, `$out`, `$project`, `$replaceRoot`, `$replaceWith`, `$sample`, `$set`, `$setWindowFields`, `$skip`, `$sort`, `$sortByCount`, `$unset`, `$unwind`.

### Find Builder

`FindBuilder` provides a fluent, type-safe interface for MongoDB find queries. It tracks the document schema through projections — `select()` reshapes the output type while `where()` and `sort()` validate against the input schema.

```ts
import { FindBuilder, FindOptions } from 'mongo-typed';

type User = {
  _id: string;
  name: string;
  email: string;
  age: number;
  active: boolean;
};

// Subclass to connect to your database
class MyFind<TInput extends object, TOutput extends object = TInput>
  extends FindBuilder<TInput, TOutput, MyFindTerminal> implements MyFindTerminal {
  constructor(private collection: Collection, options?: FindOptions) { super(options); }
  protected override create<T extends object, U extends object>(options: FindOptions) {
    return new MyFind<T, U>(this.collection as any, options);
  }
  async toArray(): Promise<TOutput[]> {
    return this.collection.find(this.options.filter ?? {}, this.options).toArray() as any;
  }
  build() { return { ...this.options }; }
}
```

Available methods: `where`, `select`, `sort`, `limit`, `skip`, `collation`, `hint`.

### FindById Builder

`FindByIdBuilder` is a restricted builder for single-document lookups by `_id`. Only `select()` and `hint()` are available — no `where`, `sort`, `limit`, or `skip`.

```ts
import { FindByIdBuilder } from 'mongo-typed';

// Subclass similarly to FindBuilder
class MyFindById<TInput extends object, TOutput extends object = TInput>
  extends FindByIdBuilder<TInput, TOutput, MyFindByIdTerminal> implements MyFindByIdTerminal {
  constructor(private collection: Collection, options?: FindOptions) { super(options); }
  protected override create<T extends object, U extends object>(options: FindOptions) {
    return new MyFindById<T, U>(this.collection as any, options);
  }
  async toObject(): Promise<TOutput | null> {
    return this.collection.findOne(this.options.filter ?? {}, this.options) as any;
  }
  build() { return { ...this.options }; }
}

// Usage in a data layer
class UserStore {
  find(filter?: Filter<User>) {
    return new MyFind<User>(this.collection, filter ? { filter } : {});
  }
  findById(id: string) {
    return new MyFindById<User>(this.collection, { filter: { _id: id } });
  }
}

// repo.find({ active: true }).select({ name: 1, email: 1 }).sort({ name: 1 }).limit(10).toArray()
// repo.findById('abc').select({ name: 1 }).toObject()
```

### Update Pipeline

MongoDB allows updates to use an aggregation pipeline instead of traditional operators. The `updatePipeline()` builder restricts the available stages to only the ones valid in updates: `$addFields`, `$set`, `$project`, `$unset`, `$replaceRoot`, `$replaceWith`.

```ts
import { updatePipeline } from 'mongo-typed';

const stages = updatePipeline<User>()
  .set({ fullName: { $concat: ['$firstName', ' ', '$lastName'] } })
  .unset('firstName')
  .build();
// Pass to collection.updateMany(filter, stages)
```

#### Extending the builder

`PipelineBuilder` is a generic base class that can be extended for custom terminal behavior. The second type parameter `TTerminal` controls what terminal methods (like `$merge` and `$out`) return:

```ts
import { PipelineBuilder } from 'mongo-typed';

interface MyTerminal {
  execute: () => Promise<object[]>;
}

class MyPipeline<T extends object> extends PipelineBuilder<T, MyTerminal> implements MyTerminal {
  async execute() {
    // run the pipeline against your database
    return this.stages;
  }

  protected override create<U extends object>(stages: object[]) {
    return new MyPipeline<U>(stages);
  }
}
```

## Clauses

`mongo-typed/clauses`, server only (see Entries). Beside the types, the library reads Mongo clauses at run time: a filter, an update (operators or a pipeline), a projection, an
aggregation expression or a document is parsed into a typed tree, as mongod 8.0 reads it. Queries ask what a tree
reads, writes or pins; transforms map its values and give back a tree that serialises exactly as given where
untouched. The operator tables are MongoDB 8.0's documented ones, checked against mongod 8.0.17 (`MONGODB_VERSION`).

### Parsing

```ts
import { parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, serialize } from 'mongo-typed/clauses';

const filter = parseFilter({ status: 'open', 'lines.qty': { $gt: 1 } });
const update = parseUpdate({ $set: { 'lines.$[l].qty': 2 } }, { arrayFilters: [{ 'l.sku': 'a' }] });
const pipeline = parseUpdate([{ $set: { total: { $sum: '$lines.qty' } } }]);
const projection = parseProjection({ name: 1, lines: { $slice: 2 } });
const expression = parseExpression({ $add: ['$total', 1] });
const document = parseDocument({ _id: 'x', lines: [{ qty: 1 }] });

serialize(filter); // { status: 'open', 'lines.qty': { $gt: 1 } }, exactly as given
```

Every parser takes `ParseOptions`: `resolve`, a reader of path segments by a schema (see `modelClauses`), and
`variables`, the names an expression may read beside the system ones (what a `$lookup`'s `let` binds). Some take more:

- `parseFilter(raw, { outerDepth })` and `parseExpression(raw, { outerDepth })`: how many levels sit above the clause,
  so the depth mongod refuses at is the one the parse refuses at. Alone, an expression counts itself below the one
  field it computes.
- `parseUpdate(raw, { arrayFilters, upsert })`: with `upsert`, the row the update may insert is held to a document's
  depth (`UpdateParseOptions`). `{}` is refused: mongod reads it as a replacement, the row replaced with an empty one.
- `parseUpdate(raw, { ignoreUndefined })` and `parseDocument(raw, { ignoreUndefined })` read a key holding `undefined`
  as absent, as the driver's own `ignoreUndefined` writes the statement: in an update of operators, a clause, an entry
  of any operator, and a key at any depth of what an entry holds, but in a condition (`$pull`'s and `$pullAll`'s, the
  array filters), where leaving a key out would widen what it matches; in a document, a key at any depth. A `Map`'s
  keys too, as the driver writes a `Map` as a document. A list keeps its elements, `undefined` ones too, which BSON
  writes as `null`. So
  `{ $set: { config: { host: 'h' }, 'config.password': undefined } }` reads as `{ $set: { config: { host: 'h' } } }`
  (without the option, `PathConflict`), `{ $set: { b: { c: undefined } } }` as `{ $set: { b: {} } }`, and
  `{ $set: { a: undefined } }` as `{ $set: {} }`. The keys are left out as the parse copies its input, in the one walk
  that checks its depth: the statement given is never written to, each property is read once, a node shared is read
  once, and its copy is shared wherever it sat (a node both stored and in a condition gets one copy for each). The
  tree keeps the reading: `setEntry`'s value and what `mapValues` returns are read so too, and one left `undefined`
  where it would be an entry's whole value is refused (`TransformRefused`): `removeEntries` removes an entry. On a
  document, a field `mapValues` maps to `undefined` is left out, but the row's `_id`, which is refused. A pipeline's
  stages are read as given.
- `parseUpdate(raw, { flatten })`: `flatten(path, op)` says which objects `$set` and `$setOnInsert` write are read as
  the fields they hold, merged into the row's object rather than written over it. It is asked of each entry, and each
  object below one it took, whose value is a plain object (not a list, a DBRef or a BSON value); its fields take the
  object's place, in its order, before the paths are checked against one another:

  ```ts
  parseUpdate({ $set: { a: 1, name: { first: 'x' }, 'name.last': 'y' } }, { flatten: path => path.raw === 'name' });
  // reads as { $set: { a: 1, 'name.first': 'x', 'name.last': 'y' } }; without it, PathConflict at 'name'
  ```

  `{}` taken reads as no entry. An object taken holding a key no path can name (empty, `$`-prefixed, dotted,
  `__proto__`, `constructor`, `prototype`) is refused (`TransformRefused`) rather than made a path, and so is one
  holding digits, which a path would read as a list's position (`{ a: { 0: 1 } }` as `a.0`, the first element of a list
  `a`), unless the schema (`modelClauses`) reads that segment as a record's key or a field it declares. With
  `ignoreUndefined`, `undefined` is left out first. The tree doesn't keep it: an entry a transform adds is written as
  given. A pipeline's stages are read as given.
- `parseProjection(raw, { grammar: 'aggregation' })` reads a `$project` stage's projection; the default is a find's.
- `parseArrayFilters(raw)` reads an update's `arrayFilters` on their own, with every refusal that needs no statement
  (each an object with one valid, distinct identifier, of the array-filter grammar, within its depth; a `null` or `undefined` one
  passed over, as mongod does, a `skipped` entry in its place). `serializeArrayFilters(entries)` writes the list back
  exactly, `null`s and `undefined`s where they were. An identifier
  no filter defines, or a filter no path uses, needs the statement: `parseUpdate` refuses those.

A parse refuses what mongod refuses, and more by decision: an object mixing operators with fields, `__proto__`,
`constructor` and `prototype` segments, `$`-prefixed segments, positional segments outside an update, a document's own
fields of those names (and a row's a pipeline constant replaces it with), keys of those names in a geospatial operand,
and unknown operators. A value a clause stores or
compares whole (a `$set`'s, a `$push`'s element, an inserted document's below its fields, an `$eq`'s or `$in`'s
operand, a document compared whole, a `$literal`'s) is data: it may hold any key, `$`-prefixed or unsafe, as mongod
stores and compares it, kept as its own data property through every parse, transform, copy and `serialize`. Where
mongod reads a value's keys, the parse does too: a `$in` or `$nin` element led by a `$` key is an operator object
(refused), as is an `$all` element led by an operator, a document holding `$ref` and `$id` is compared whole as a
DBRef, and a row's `_id` holds no `$`-prefixed key but a DBRef's, wherever a document, an update or an upsert's seed
puts it there.
`canonical(tree)` rebuilds a tree from its parts; `and()` and `or()` fold filters, refusing a fold mongod's planner
would refuse.

### Queries

- `fieldConditions(filter)`, `conditionLeaves(filter)`, `comparisons(filter, match?, { expand })`, `filterReads(filter)`,
  `opaqueNodes(filter)`: what a filter names, compares and reads, `$expr` and `$elemMatch` included.
- `filterClauses(filter, { through })`: every clause of a filter where it sits (`ClauseAt`: the clause, its `kind`, its
  `context`, the element `base` it is read below, and for a field or deferred clause its `path` from the root), in the
  filter's key order, each before what it holds: field, `$expr`, opaque, deferred and logical clauses alike, element
  filters below their field. Its field entries are `fieldConditions`', in order. `clauseReads(at)` reads one entry, with
  what it holds, at its place: an `$expr`'s reads without parsing it alone, and no search of the filter. `filterClauses`
  takes an array filter too (`parseArrayFilters`', a parsed update's), its paths starting with its identifier; the other
  filter queries take a filter only.

  ```ts
  const filter = parseFilter({ status: 'open', $or: [{ $expr: { $gt: ['$total', 10] } }, { lines: { $elemMatch: { qty: 1 } } }] });

  for (const at of filterClauses(filter)) {
  	switch (at.kind) {
  		case 'field': // status, lines, lines.qty (base: lines)
  			judge(at.path, at.clause.condition);
  			break;
  		case 'expr': // paths: total
  			judgeReads(clauseReads(at));
  			break;
  		case 'operator':
  			judgeOpaque(at.clause.op);
  			break;
  	}
  }
  ```
- `equalityPins(filter, mode)` and `pinnedId(filter)`: what a filter pins its paths to: the row an upsert seeds
  (`mongoSeed`), what every matched row holds (`everyRow`), or top-level equalities (`topLevel`). `mongoSeed` reads
  values as the driver sends them with its `ignoreUndefined` off, the default: `undefined` as `null`, a `Map` of
  string keys as the document of its entries (the driver refuses any other key, and such a `Map` is the same as itself
  alone), a DBRef's `$id` and fields as bson writes them (a key holding `undefined` left out, at any depth). So
  `{ name: { $in: [undefined, null] } }` seeds `name: null`, as does `{ name: undefined }`, and
  `{ a: { b: undefined } }` seeds `a: { b: null }`: each `undefined` in a list, a `Map` or a plain object, at any depth,
  is reported as `null`. A BSON value is reported as it is: a DBRef holding `x: undefined` is sent with no `x`, and a
  Code's scope holding `y: undefined` is sent with `y: null`, or with no `y` inside a DBRef's `$id` or fields. A client with `ignoreUndefined` on sends another
  filter, a key holding `undefined` in an object left out (a list's still `null`): `{ name: undefined }` seeds no
  `name` there, and `{ a: { b: undefined } }` seeds `a: {}`. Filters take no `ignoreUndefined` option, as leaving a
  condition's key out widens what it matches: such a client's filter is read by parsing what it sends, those keys
  left out.
- `writes(update)` and `storedValues(update, { expand })`: every path an update writes, and every value it stores there,
  pipeline constants included, each expression with what it `reads`. A whole-row stage writes an empty path.
- `projectionReads(projection)`: each field a projection computes (an expression, not a constant), and what it reads.
- `reads(expression)`: the paths an expression reads (and of those, `shapeOnlyPaths`, asked only their size,
  whether a list, or their type: still read, as a size or a type tells something, but no field below them), the reads
  of variables it binds itself (`through`: the variable, the stored path it stands for or `undefined` for a computed
  value, the path read below it; precision on top of `paths`, which already holds what such a read reaches, never
  needed for soundness), `isByName` (a field read by a name held as data:
  `$getField`, `$setField`, `$unsetField`, `$objectToArray`, `$arrayToObject`, a `$sortArray` by fields, a script),
  `isRebound` and
  `isUncheckable` (whether it may read a field it names only when it runs: a script, a computed or dotted `$getField`
  name, a rebound system variable, a variable bound outside it; a `$getField` of a plain name is checkable).
  `filterReads` carries the three flags for a filter's `$expr`s.
- `documentValues(document)` and `valuesAt(value, at, match)`: the values a document or a stored value holds, by path.
  A key no path can name (empty, `$`-prefixed, dotted, `__proto__`, `constructor`, `prototype`) is a `valueKey`
  segment there, as in `expand`: its `raw` spells the key, and reads back as no path.
- `pathMatcher(paths, { relation })`: matches paths field by field, positions and indexes left out, by `exact` (the
  default), `within`, `covers` or `overlaps`.

### Transforms

`mapValues(tree, match, map, options?)` and `mapValuesAsync(...)` replace each value at a path `match` matches: a
filter's operands (with `{ expr: true }`, its `$expr` constants compared with a matched field, at any depth of the
expression, list and named arguments alike, a list or document of constants offered whole), an update's stored values
and every constant a pipeline
stores, a document's values. A mapped value goes back as a constant, wrapped in `$literal` where it would read as an
expression; a filter's value compared whole that would read as operators (a document with a `$` key) goes back under
`$eq`, as does any document but a DBRef mapped into a `$pull`'s condition; a `$push` or `$addToSet` value that would
read as modifiers as the one element of `$each`; a mapping that would change an operator's meaning (a value turned into
a pattern, a `$in` element led by a `$` key, an `$all` element led by an operator) or put a `$`-prefixed key in a row's
`_id` is refused. A transform matches by `exact` or `within` only, and visits a node
a value shares once per place it sits.

### Structural transforms

These change a tree's shape: parse once, change the tree, `serialize` once. Each is pure: it gives back a new tree,
sharing every node it leaves alone, or the tree it was given when nothing changes. A clause or entry a transform adds
is parsed where it lands, read as the tree was (its schema, its `variables`, its depth); what the change can break
besides is checked (two clauses on one key, a conflict between update paths, the array filters' use, the planner's
rules, the depth a wrap adds), with the `ClauseError` the parse would give; what it leaves alone is never read again,
and serialises exactly as given. A refusal the library makes of its own, where mongod would take the result but it
isn't what the transform was asked for, is `TransformRefused`. A tree made of several (`and()`, `or()`, a merge or
narrowing of projections) is read as they all were where they agree; where they don't, without a schema, with every
variable any binds, and as deep as the deepest sits.

```ts
import { flatten, mapPaths, mergeProjections, moveEntry, narrowProjection, parseFilter, parseProjection, parseUpdate, pathMatcher, projectionOf, removeEntries, removeFromProjection, replaceClauses, serialize, setEntry, split, withoutOperator } from 'mongo-typed/clauses';

const filter = parseFilter({ $and: [{ owner: 'u1' }, { status: 'open' }], $or: [{ owner: 'u2' }, { total: 1 }] });

// Rename every path the tree reads or writes by prefix; `from: ''` prefixes the whole row.
serialize(mapPaths(filter, [{ from: '', to: 'doc' }])); // { $and: [{ 'doc.owner': 'u1' }, { 'doc.status': 'open' }], $or: [{ 'doc.owner': 'u2' }, { 'doc.total': 1 }] }

// Replace or drop field clauses, through logical arms and $elemMatch. An arm left empty drops out of $and, drops the
// whole $or (an empty arm matches every row), and is refused in $nor. An arm it takes nothing from stays, {} too.
serialize(replaceClauses(filter, pathMatcher(['status']), () => null)); // { $and: [{ owner: 'u1' }], $or: […] }

// Or put filters in a clause's place, ANDed with the object holding it: each an arm of that object's $and.
const late = parseFilter({ $expr: { $gt: ['$total', 10] } });
serialize(replaceClauses(parseFilter({ status: 'open', $and: [{ owner: 'u1' }] }), pathMatcher(['status']), () => ({ and: [late] }))); // { $and: [{ owner: 'u1' }, { $expr: … }] }

// Split in two: only top-level and $and clauses move; an $or or $nor naming a claimed clause stays whole in rest, in held.
const { held, matched, rest } = split(filter, clause => clause.kind === 'field' && clause.path.raw === 'owner');
// matched: { owner: 'u1' }; rest: { $and: [{ status: 'open' }], $or: [{ owner: 'u2' }, { total: 1 }] }; held: [the $or]

serialize(flatten(parseFilter({ $and: [{ a: 1 }, { b: 1 }], c: 1 }))); // { c: 1, a: 1, b: 1 }
serialize(withoutOperator(parseFilter({ a: 1, $comment: 'x' }), ['$comment', '$text'])); // { a: 1 }

const update = parseUpdate({ $inc: { n: 1 }, $set: { a: 1, 'xs.$[e].v': 2 } }, { arrayFilters: [{ 'e.k': 1 }] });

serialize(setEntry(update, { op: '$set', path: 'b', value: 2 })); // { $inc: { n: 1 }, $set: { a: 1, 'xs.$[e].v': 2, b: 2 } }
serialize(removeEntries(update, pathMatcher(['xs'], { relation: 'within' }))!); // { $inc: { n: 1 }, $set: { a: 1 } }, its array filter dropped
serialize(moveEntry(update, { op: '$set', path: 'a' }, '$setOnInsert')); // { $inc: …, $set: { 'xs.$[e].v': 2 }, $setOnInsert: { a: 1 } }
serialize(withoutOperator(update, '$inc')!); // an update's operators, or a pipeline's stages; undefined where none would be left

serialize(mergeProjections(parseProjection({ a: 1 }), parseProjection({ _id: 0, b: 1 }))); // { a: 1, b: 1 }: what either shows
serialize(narrowProjection(parseProjection({ a: 1, 'b.c': 1 }), parseProjection({ b: 1 }))); // { 'b.c': 1 }: what both show
serialize(removeFromProjection(parseProjection({ a: 1, b: 1 }), ['b', '_id'])); // { _id: 0, a: 1 }
serialize(projectionOf(['a', 'a.b', 'c'])); // { a: 1, c: 1 }
```

- `replaceClauses(filter, match, replace)`: `replace` returns a clause, a list of them, `null` to drop it, or
  `{ and: filters }` to drop it and AND `filters` into the object holding it (the root, a logical arm, an element
  filter). Each filter goes whole as an arm of that object's `$and`: appended to the one it holds, or, where it holds
  none, one put where the first such clause sat. So the filters may hold any key (`$and`, `$or`, `$expr`, a field the
  object names) without meeting the object's keys or one another's, and the object matches what it matched without
  the clause, and each filter. Each filter must be a tree a parse or transform made, as `and()` takes. An empty filter
  (`{}`) adds nothing to the AND and is dropped, so `{ and: [{}] }`, `{ and: [] }` and `null` are one: the clause
  drops out, and an arm that leaves empty drops out of `$and`, drops the `$or`, or is refused in `$nor`, as above.
- `split(filter, predicate, { through })` reaches `$and` arms (`through: 'and'`, the default) or the top alone
  (`'top'`); `matched` and `rest` together match what `filter` matched. A clause the predicate claims inside an `$or`
  or `$nor` (or, with `'top'`, an `$and`) can't move: `held` lists the clauses that keep one, so a caller that must
  move every claimed clause knows which it couldn't.
- `mapPaths(tree, renames, { resolve })` renames paths by prefix: each `{ from, to }` moves `from` and every path
  below it to `to`; `from: ''` prefixes the whole row. An empty list returns the same tree.
  - **Renamed:** a filter's fields (below `$elemMatch` too) and a deferred clause's key, whole; an update's paths,
    `$rename` targets, `$pull` conditions' and `$push` `$sort`s' fields, and its array filters' fields, read as the
    lists they filter; a projection's paths and `$elemMatch` fields; every plain reference an expression holds (`'$a'`,
    `'$$ROOT.a'`, `'$$CURRENT.a'`). Renamed paths are read by the tree's schema, or by `resolve` for a move into
    another, which then reads the tree.
  - **A projection's `_id`:** where a rename moves `_id`, the projection shows the moved `_id` exactly when it showed
    `_id` before, and always hides the row's own `_id`: `{ a: 1 }` under `'' → doc` is
    `{ _id: 0, 'doc._id': 1, 'doc.a': 1 }`, and `{ _id: 0, a: 1 }` is `{ _id: 0, 'doc.a': 1 }`.
  - **Matching:** a rename names fields and record keys alone, never a positional segment or an index. It passes
    through a path's positional (`$`, `$[]`, `$[e]`) and index segments, keeping them in place, and through one may
    rename only what lies below the last: `xs.k → xs.q` renames `xs.$[e].k` and `xs.0.k` (`0` an index), and
    `xs.k → zs.k` is refused there, as it keeps the list `xs`. A record key in digits is matched as written. Digits no
    schema reads are taken both ways, and refused where the two readings rename apart.
  - **Refused** (`TransformRefused`): the renames are a move of stored data, so the tree must touch the same data
    after it as before. For each path P the tree touches and no `from` moves (a field it filters or reads, one read
    whole, an entry it writes, a path a projection shows or hides, a read relative to a base, a deferred key):
    - landing: a `to` at, above or below P;
    - leaving: a `from` strictly below P, where P is read whole, written or shown;
    - except a move inside P (`from` and `to` both strictly below it), unless P is read whole: it changes P no more
      than the paths below it say. Beside a read of a field (`$exists`, `$size`, `$type`, a comparison with a
      value), data may leave it.

    Whole reads are `'$doc'`, an object a filter compares `doc` with, a `$map`'s input (so a field below it), and a
    deferred key. Also refused:
    - renames naming no field, and two `from`s or two `to`s where one is at or below the other;
    - a read relative to a base the rewrite reaches (`$$this.sku` of a `$map` over `$lines`, a `$let` variable's
      `$$v.a`, each key of an object compared or stored at a path), moved apart from its base;
    - data renamed into a projection's `_id`, and an exclusion projection under `from: ''`: no exclusion confines
      what it shows to the moved row;
    - any rename, where the tree reads what no path traces: `$where`, `$jsonSchema`, a read by name (`$getField`
      and its kin, `$objectToArray`, `$arrayToObject`, a `$sortArray` by fields, a script), the row read whole or
      through an alias, a rebound system variable, a variable over a computed value, an object written other than
      compared with a plain reference; so does a pipeline update.

    The result is held to the parse's rules too (keys, lengths, conflicts, a projection's mode).
- `setEntry(update, { op, path, value })` replaces or adds one entry; the same tree comes back where that entry is
  there already. `moveEntry` moves an entry's value to another operator (`$rename`, whose entry is a path, refused).
  `removeEntries` takes a `pathMatcher` (by `exact` or `within`; a `$rename` matched by either end) or a test of
  `(entry, clause)`. `removeEntries` and `withoutOperator` drop an array filter no path names any longer, which mongod
  would refuse; where they would leave an update of operators with no entry, they give `undefined` back (typed
  `UpdateTree | undefined`), as `{}` would replace the row: the caller skips the write. A pipeline left empty changes
  nothing, and stays.
- `removeValues(tree, match, test)` takes values out of what an update stores or a document holds: a key out of its
  object, an element out of its list (those after it moving up), at each path `match` matches that `test` takes. It
  asks of what lies below an update's entries (what `$set`, `$setOnInsert`, `$max`, `$min`, `$push` and `$addToSet`
  store, and each item `$each` adds), or of a document's values, its fields among them; never of a condition, nor of an
  entry's own value, which the entry transforms change. Each value is asked once what it holds has been, without what
  was taken from it, so one pass leaves nothing `test` would take:

  ```ts
  const empty = (site: ValueSite) => site.value === '' || (typeof site.value === 'object' && site.value !== null && Object.keys(site.value).length === 0);

  serialize(removeValues(parseUpdate({ $set: { lines: [{ note: '', qty: 1 }, {}], meta: { a: { b: '' } } } }), () => true, empty));
  // { $set: { lines: [{ qty: 1 }], meta: {} } }: `meta` itself is the entry's value, left to removeEntries or moveEntry
  ```

  An entry left empty stays (`{ $each: [] }` too). An object it changes is written back as a plain one, as `mapValues`
  writes one. An element's path holds its index as read: a test reading indexes is asked of each as read, and a second
  pass reads them anew. A pipeline is refused (`TransformRefused`), and so is a filter, a `TypeError`: taking an
  operand out would change what it matches. As `mapValues` does, it visits a node a value shares once per place it
  sits, so its work multiplies with the sharing.
- `withoutOperator(tree, op | ops)` takes operator names only (`replaceClauses` drops clauses by a test). It refuses
  to empty an `$or` arm: dropping the arm would narrow the `$or`, keeping it empty would widen it to every row, and
  which was meant it can't tell. An `$and` arm, or the filter's top, left empty is no such question: `{}` matches what
  the operator's removal says.
- The emptied-arm rule, shared by `replaceClauses` and `withoutOperator`: an arm is emptied where the walk took a
  clause from it, directly or through an arm below it that it emptied, and what is left matches every row (no clause,
  or only `$and`s and `$or`s whose every arm does, as `{ $and: [{}] }`). An arm it took nothing from stays as it was,
  `{}` included, beside an arm it changed: `{ $nor: [{}, { a: 1 }] }` with `a` replaced keeps its `{}`. The rule reads
  structure, not meaning: an `$or` with only one `{}` arm also matches every row, but a changed arm left holding one
  isn't emptied (`{ $nor: [{ a: 1, $or: [{}, { b: 1 }] }] }` with `a` dropped gives `{ $nor: [{ $or: [{}, { b: 1 }] }] }`),
  as in 3.1.0.
- `flatten` lifts clauses and adds none: it never refuses a filter a parse took. It changes their order: the clauses
  it lifts follow the filter's own, and the `$and` arms it leaves go last, in one `$and`.
- The projection algebra reads projections by path, a path covering what lies below it. Merging: both keeping, the
  union, `$meta` beating `1`, a `$slice`, `$elemMatch` or positional `a.$` beside `1` giving the whole field; both
  removing, what both remove; one of each, what the removing one removes and the keeping one doesn't keep. Narrowing:
  the intersection, a spec of the allowed one kept. `_id` shows in a merge if either shows it, in a narrowing only if
  both do. A positional `a.$` is a spec at `a`, covering what lies below it. A result no projection can say is refused
  (`TransformRefused`): keeping a field but removing one below it, the matched element minus a field, a spec inside an
  exclusion, a computed field in a narrowing (whose reads it can't hold back), an `_id` read in part or with a spec.
- `projectionOf(paths)` builds a projection keeping `paths`.

### A node's source

A parsed node keeps what it was parsed from, so `serialize` writes it back exactly, key order and spelling included.
That source is out of sight, in private fields of the node that every copy of this major shares (two builds, two
installs round-trip one another's trees exactly). Node types are read-only and have no `raw` field (a path's or a field
reference's `raw` is its spelling, part of the node). A transform rebuilds each node it changes, and its ancestors,
from their parts.

A tree can't be edited by hand. A root spread, built or cloned carries no brand, so every function refuses it (see
Tree brand), and editing a tree's nodes in place, through a cast, is unsupported. A tree changes through the
transforms: `mapValues` for values; `replaceClauses` and `split` for field clauses; `withoutOperator`, `flatten`,
`and()` and `or()` for its operators and arms; `setEntry`, `removeEntries` and `moveEntry` for an update's entries;
`mapPaths` and the projection algebra for paths. A clause handed back to `replaceClauses` may be one spread from the
tree's own and edited: it is parsed where it lands, a new node, so it serialises its edit:

```ts
const filter = parseFilter({ status: { $in: ['open', 'held'] } });
const edited = replaceClauses(filter, pathMatcher(['status']), clause => ({ ...clause, condition: { kind: 'equals', value: 'closed' } }));

serialize(edited); // { status: 'closed' }
```

What no transform reaches (an `$expr`, `$text` or `$where` clause, a logical arm as a whole, a projection's entries,
a pipeline's stages, an expression's root) is edited as a clause: `serialize` the tree, edit the plain clause it
gives, and parse that again. A parse takes plain clauses only, and refuses a tree.

A tree owns its data, both ways. A parse copies its input, in the walk that checks its depth, reading each property
once, so the value checked is the value kept: the caller may reuse or change its object freely, and the tree still
writes what was checked. `serialize` (and `serializeArrayFilters`) writes a fresh object each time, so a driver adding
an `_id` to an insert, or any edit of the output, reaches no tree. What `mapValues`' map returns is copied in, as is a
clause or entry a transform parses, and a parse's options (`variables`); what a transform carries over from a tree is
the tree's own already. Those are the only copies. The queries (`comparisons`, `conditionLeaves`, `fieldConditions`,
`equalityPins`, `storedValues`, `documentValues`, `valuesAt`, `opaqueNodes`, `filterReads`, `deferredParts`) and the
callbacks (`mapValues`' map, `replaceClauses`' replace, `split`'s predicate and `held`) hand out the tree's own nodes
and values, by identity (`clause === found` holds), read-only: editing them is unsupported. A `mongoSeed` value
holding `undefined` in a list, a `Map` or a plain object is the one exception: a copy with `null` in its place. `cloneClause` from
`mongo-typed/testing` copies one, to edit and hand back through a transform (a clause to `replaceClauses`, a value
from `mapValues`' map); a copy of a root is no tree.

Objects keep their prototype (a null one too), a node shared stays shared, and a value that holds itself is refused.
A `Date` and a `RegExp` are copied. Bytes (a `Buffer`, a typed array, an `ArrayBuffer`, a `DataView`) and a BSON class's
value (`ObjectId`, `Long`, `Decimal128`, `Binary`, `BSONRegExp`, the `DBRef` class, …) are kept by identity, in and
out: the caller must treat them as immutable (a `Binary`'s buffer included). A clone of a tree (`structuredClone`, a deep copy) is
new objects throughout: it carries neither the brand nor the sources, so it is refused as a tree built by hand is.

### Tree brand

Every root a parse makes (a filter, an update, a projection, an expression, a document, and each array filter) carries
a non-enumerable `Symbol.for('mongo-typed.tree')` holding the major version, `3`: it means "made and checked by this
library", by a parse or by a transform of a tree that carried it. `isClauseTree(value)` checks it, and `isFilterTree`,
`isUpdateTree`, `isProjectionTree`, `isExpressionTree`, `isDocumentTree` and `isArrayFilterNode` check it with the
grammar. A tree built by hand, spread from a parsed one, or cloned, carries none, and nor does a plain object of a
tree's shape: a raw filter on a `kind` field is not a tree. `Symbol.for` makes two copies of the library read one
another's trees; the version keeps another major's apart. The brand stays out of `Object.keys`, JSON and spreads.

Every function that takes a tree (`serialize`, `serializeArrayFilters`, the queries, the transforms) refuses anything
else with a `TypeError`, a programmer's mistake rather than a `ClauseError`: a plain clause, a tree built by hand,
spread or cloned, a tree of the wrong grammar, or a sub-tree. A node inside a tree carries no brand of its own unless
it is itself a root the library made: `and()` and `or()` keep their input filters as arms, and an update holds its
array filters, each branded, the ones a parse passed over too. A branded root of a kind this copy doesn't know (a
later 3.x's grammar) is refused the same way, and so is a node of an unknown kind met while writing a tree out. A
plain filter or projection cast past the types is never written out as `undefined`, which a driver would read as
every row, or the whole row.

A query reads inside a tree from its root, since a node inside it is no tree of its own: `filterReads` tells what a
filter's `$expr`s read; each `expression` entry `storedValues` gives (a pipeline's computed field, a `$project` stage's,
what `$replaceWith` or `$replaceRoot` leave) carries `reads`, what that expression reads, as `reads` would tell; and
`projectionReads(projection)` lists each field a projection computes, with its `path` and `reads`. A
variable the statement binds (`variables`) is read as bound outside the expression: `isUncheckable`.

### Deferred clauses

Part of a filter may belong to another schema, to be split off and parsed later by whoever owns it. Parsing it now,
by the wrong schema, reads it wrongly (digit segments, declared paths) or wastes the work. `defer` leaves it unread:

```ts
const filter = modelClauses(ticket).parseFilter(raw, { defer: { match: pathMatcher(['account'], { relation: 'within' }) } });
const { matched, rest } = split(filter, clause => clause.kind === 'deferred');

for (const { prefix, raw: part } of deferredParts(matched)) modelClauses(account).parseFilter(part); // keys relative to `prefix`
```

- A field clause whose path lies strictly below a matched prefix (`account.name` below `account`) becomes a
  `DeferredNode`: its path and its value as given. The prefix itself (`{ account: 'a1' }`) is read as ever.
- Only where every row must satisfy it: the filter's top and its `$and` arms (`through: 'and'`, the default), or the
  top alone (`through: 'top'`). Never inside `$or`, `$nor`, `$not` or `$elemMatch`: those read as ever.
- The key itself is checked (unsafe and `$`-prefixed segments, its length), and the value as plain data of no
  grammar: no hole, nothing holding itself, within the filter's depth; its operators and the keys it holds are the
  later parse's to check.
- A deferred clause is unread, so it is no clause to send: `serialize` refuses a filter still holding one
  (`TransformRefused`). Split the deferred part off (or parse it, and rejoin it through `and()`) before the filter
  reaches a driver. A deferred clause handed to `replaceClauses` inside a clause stays deferred.
- Queries report it as opaque at its path (`opaqueNodes`, `filterReads`), never as a pin or a comparison;
  `mapValues` and `replaceClauses` leave it alone, and `mapPaths` moves its key whole.
- `deferredParts(filter)` hands the deferred clauses at its top and in its `$and` arms over, grouped by prefix, each
  a filter (`raw`) relative to it. The later parse's `ClauseError` paths are relative to that prefix too: prefix them
  with `prefix.raw` to report them.

#### Sparing a key the row stores

A prefix may hold keys of the row's own beside the other schema's fields: a reference stores the `id` and `namespace`
of the row it names, and only the rest of what lies below it is that row's. `spare` leaves those to be read as ever:

```ts
const stored = new Set(['id', 'namespace']);
const defer = {
  match: pathMatcher(['ref'], { relation: 'within' }),
  spare: (path: FieldPath, prefix: FieldPath) => stored.has(path.segments[prefix.segments.length]!.text)
};
const filter = modelClauses(ticket).parseFilter({ 'ref.id': 'r1', 'ref.name': { $regex: '^a' } }, { defer });
// 'ref.id': a field clause, read by ticket's model; 'ref.name': deferred
```

- `spare(path, prefix)` is asked once for each clause the parse would defer: `prefix` is the one it would defer below
  (the shortest `match` matches, read by the schema), `path` the clause's path as the `DeferredNode` would hold it
  (read without the schema). The prefix itself is never deferred, so `spare` is never asked about it.
- Both are copies of its own: whatever `spare` does with them, it can't change the tree. (`match`, as in 2.0, is
  handed the prefix itself: it is read-only.)
- It is asked once the clause's key is checked (unsafe and `$`-prefixed segments), and before the checks a deferred
  clause gets after that, of its length and its value. So it may be asked about a clause the parse then refuses: a
  key too long, or a value holding a hole or itself. Nor does an answer mean the parse took the filter: a later
  clause may still be refused.
- A spared clause is a field clause, parsed as though no deferral were given: by the schema's resolver (its record
  keys, indexes and declared paths, a zero-led index refused), its operators, operands and `$not` checked as any
  field's, an `$elemMatch` read as an element filter (inside which nothing defers, as ever), and a document compared
  whole read as any value (any key below its own, none of those `$`-prefixed beside a field).
- A spared clause is never deferred below a longer prefix `match` matches: a `within` matcher matches every path below
  its own, so `ref.seen.2024` spared below `ref` is read as ever, not deferred below `ref.seen`.
- It is a field clause in every way after: `split` on `kind === 'deferred'` leaves it in `rest`, the queries read it,
  and `serialize` writes it.
- `spare` must be a function returning a boolean. Anything else, either way, is a `TypeError`: a `spare` that isn't a
  function (`null` included) before anything is read, an answer that isn't a boolean when it is given.
- Every 3.x copy reads `spare`. A 2.x copy's tree carries the brand `2`, which a 3.x copy refuses, so a 2.0 copy,
  which ignores `spare` and defers the clause it would leave, never hands this one a tree. Where 2.x copies alone may
  meet, ask the copy whose parse you call:

  ```ts
  // true from 2.1 on; a 2.0 copy defers the clause.
  const readsSpare = parseFilter({ 'p.k': 1 }, { defer: { match: () => true, spare: () => true } }).clauses[0]?.kind === 'field';
  ```

#### How the parts are written

`deferredParts(filter, { order, merge })` says in which order the clauses are met and how a part holds them:

- `order: 'depth'`, the default: each `$and` arm read whole where it sits, as 2.0 met them. `order: 'breadth'`: level
  by level, an object's own clauses before those in the arms of its `$and`s, each level in order.
- `merge: 'and'`, the default: each clause plain where no key repeats, otherwise every clause in an arm of one `$and`,
  as 2.0 wrote them. `merge: 'firstPlain'`: the first clause met on a key plain, and each repeat in an arm of one
  `$and`, which sits among the part's keys where the first repeat was met.

```ts
const filter = parseFilter({ 'c.a': 1, $and: [{ 'c.b': 2, $and: [{ 'c.a': 3 }] }, { 'c.a': 4 }], 'c.b': 6 }, { defer });

// The part below `c`, each way:
deferredParts(filter);                                          // { $and: [{ a: 1 }, { b: 2 }, { a: 3 }, { a: 4 }, { b: 6 }] }
deferredParts(filter, { order: 'breadth' });                    // { $and: [{ a: 1 }, { b: 6 }, { b: 2 }, { a: 4 }, { a: 3 }] }
deferredParts(filter, { merge: 'firstPlain' });                 // { a: 1, b: 2, $and: [{ a: 3 }, { a: 4 }, { b: 6 }] }
deferredParts(filter, { merge: 'firstPlain', order: 'breadth' }); // { a: 1, b: 6, $and: [{ b: 2 }, { a: 4 }, { a: 3 }] }
```

- **Depth.** `deferredParts` checks no depth: the later parse holds each part to a filter's, as it holds any filter.
  In a part, a plain clause's value sits one level down and an arm's three (the list and the arm); in the filter it
  sat one level down at the top and two more for each `$and` it was met through. With `breadth` and `firstPlain`, no
  clause sits deeper in its part than it did: one object names a key once, so each repeat lies in an `$and` arm, and
  breadth meets the top first. So a part of a filter within depth is within depth too, counted from its own root.
  Either default can put a clause two levels deeper: `merge: 'and'` moves every clause under `$and` once a key repeats,
  and `depth` with `firstPlain` may meet an arm's clause before the top's, leaving the top's to repeat.
- **Order is the tree's.** It is the order of the tree handed in. `split`'s `matched` holds what it claims at one
  level (or in arms of one `$and`), in the depth-first order `split` met them: its parts are the filter's in the
  default order, but ask the filter itself for `breadth`.
- Options it can't read are a `TypeError`: a second argument that isn't an object (`null`, an array, a number; so
  `filters.map(deferredParts)`, which hands it the index, is refused), or an `order` or `merge` it doesn't name
  (`null` included). `undefined` reads as the default, as does a key it doesn't know.

### Errors

Every refusal is a `ClauseError` (`isClauseError(error)`, true across copies of mongo-typed), with a `code`, the `path` it sits at and a `detail`, in
mongod's words where mongod refuses it too. The codes (`CLAUSE_ERROR_CODES`):

| Code | Refused |
|---|---|
| `DuplicateArrayFilter`, `MissingArrayFilter`, `UnusedArrayFilter` | array filters that repeat, are missing, or go unused |
| `EmptySegment` | an empty path segment outside a filter |
| `InvalidClause` | a clause mongod refuses whole: one of the wrong form, a top-level-only operator below the top, a path too long |
| `InvalidIdentifier` | an array filter identifier, in a path (`$[Bad]`) or its filter, mongod refuses |
| `InvalidOperand` | an operand of the wrong shape, type, arity or range |
| `InvalidVariable` | a variable name mongod refuses: empty, of a character it refuses, or a system variable rebound |
| `MalformedIndex` | a zero-led position where a schema calls the segment an index |
| `MatchedTwice` | an upsert seeding one path twice, or a path and one below it |
| `MixedOperators` | an object mixing operators with fields |
| `NestingDepth` | nesting past `MAX_DEPTH` |
| `NotPlainData` | a value holding itself, or one that isn't plain data |
| `OperatorSegment` | a `$`-prefixed segment, a document's `$`-prefixed field, a `$`-prefixed key in a row's `_id` or a geospatial operand |
| `PathConflict` | two update paths that conflict |
| `PipelineField`, `PipelineStage` | a pipeline field or stage an update refuses |
| `PositionalCount` | more than one `$` in an update path |
| `PositionalInFilter` | a positional segment outside an update |
| `RefusedPlan` | a filter mongod's planner refuses: two `$near`s, `$near` under `$or`, two `$text`s, `$text` beside `$near` |
| `RenameTarget` | a `$rename` target mongod refuses |
| `SparseArray` | a list with holes, which BSON can't hold |
| `TransformRefused` | a transform's result the library won't give, though mongod might take it: one wider than asked (an `$or` arm emptied), one no clause can say (a projection's), an update emptied, a path moved where the tree reads fields no path names |
| `UndefinedVariable` | a variable no scope defines |
| `UnknownOperator` | an operator MongoDB 8.0 doesn't document |
| `UnsafeKey` | `__proto__`, `constructor` or `prototype` as a segment, a document's field, a field an expression's document computes, or a key of a geospatial operand |

`MAX_DEPTH` holds the depth each grammar may nest to, each object and list a level, as mongod 8.0.17 takes it: a filter
or projection 200, an update document 198, an array filter 197, a document 180, an expression 200 (each operator two
levels, its argument list counted).

### `mongo-typed/clauses/zod`

Needs `zod` 4.6.7 or later (an optional peer). Server only, as the clause library it reads by is.

```ts
import { filterCodec, modelClauses, pathSpace } from 'mongo-typed/clauses/zod';

const clauses = modelClauses(User); // every parser above, reading paths by the model
clauses.parseFilter({ 'labels.2024': 'x' }); // a record key, not a position

const where = filterCodec(User, { forbiddenPaths: ['password'], untrusted: true });
where.parse({ createdAt: { $gte: '2026-10-01T00:00:00.000Z' } }); // the ISO string decoded to a Date
```

`filterCodec(model, options)` is a Zod codec for a filter on `model`: decoding parses it by the model, refusing what the
parse refuses, and converts each value by its field's codec (an ISO string to a `Date` for a `z.date()` field); encoding
goes back. A date declared in a union, a pipe (`z.preprocess(…, z.date())`) or a tuple is read too, though not encoded,
and text that is no date stays text there, without an issue. So does an ISO string where the field may also be a string,
of whatever format, or something the model doesn't name (`z.unknown()`, what a `.transform()` makes): with
`z.union([z.date(), z.string()])` it is compared as text, and finds no row that holds a date. Objects of a union that
declare a field differently are tried in order, as in a parse. Whatever goes wrong is an issue, never a throw.
`forbiddenPaths` refuses a filter naming those paths, below them, through `$elemMatch` or inside a value compared whole,
and refuses `$expr`, `$where` and `$jsonSchema`, which name fields where they can't be checked. `untrusted` refuses
operators that run code, and anything but plain data.

An issue for a clause the parse refuses carries the `ClauseError`'s code and its path in the filter in `params`
(`FilterIssueParams`: `{ clauseCode, clausePath }`, the path `''` for the filter whole), so an API can report it
with its own error keys, by field. The path is the refusal's position in the clause, logical arms and the
`$elemMatch` or `$not` it sits below included (`$or.1.items.$elemMatch.a.constructor`): strip those to get the field.
A path of exactly `__proto__` is a top-level key.

```ts
const result = where.safeParse({ name: { $like: 'a' } });

result.error?.issues[0]?.params; // { clauseCode: 'UnknownOperator', clausePath: 'name.$like' }
```

`pathSpace(model)` lists the paths a model declares, for the arbitraries below.

### `mongo-typed/testing`

Needs `fast-check` 5 (an optional peer).

- `arbFilter`, `arbUpdate`, `arbProjection`, `arbExpression`, `arbDocument`, `arbPath` and `arbValue`: fast-check
  arbitraries of valid clauses in every form mongod takes, drawn from a model's `pathSpace` and your `values` when
  given; `arbInvalid()` draws clauses a parse must refuse, with their codes.
- `differentialAsync(oldFn, newFn, arbitrary, options)`: runs two implementations on the same inputs and reports each
  difference not allowed by name.
- `parseRefusals(names?)`: the decided refusals a parse makes (mixed operators, unsafe keys and `$` segments,
  unknown operators, operand shape and arity, refused plans, depth, a top-level `__proto__`, sparse lists), as
  `differentialAsync`'s `allow` entries matched by `ClauseError` code, with `PARSE_REFUSAL_SEEDS` reaching each.
- `arbKeyedValue`: values whose objects hold the keys mongod stores in a value and a path can't name (`$`-prefixed,
  operator and DBRef names among them, `__proto__` as an own key, `constructor`, `prototype`, dotted, positional), to
  pass as `values` or place at a value's position; no default draws them.
- `isSameClause`, `cloneClause`, `bsonStandIn`, `VALID_SEEDS` and `INVALID_SEEDS`.

### Changes in 3.6.0

- `zod` is needed at 4.6.7 or later, the version this package is tested with; it was 4.1.0. The other entries don't use zod,
  but npm refuses to install any of this beside an older one.
- Fix: `filterCodec` left an ISO string as text where the field declares its date in a union, a pipe such as
  `z.preprocess(…, z.date())`, or a tuple compared whole, so the filter found nothing. It is now read as the date, unless
  the field may also be a string or something the model doesn't name.

### Changes in 3.5.0

- `mongo-typed/testing` needs fast-check 5; 4 is no longer taken. The other entries don't use fast-check, but npm refuses
  to install any of this beside fast-check 4.
- `differential` is gone, as fast-check 5 runs no property synchronously: `await differentialAsync(...)` takes the same
  arguments, and synchronous functions too.

### Changes in 3.4.3

- Parsing is 15-45% faster: what a node was parsed from sits in private fields of the node, no longer in a `WeakMap`.
  Nothing is parsed, refused or written differently, and copies of 3.x loaded together still share it.

### Changes in 3.4.2

- Fix: `mergeProjections`, `narrowProjection` and `removeFromProjection` lost the path above a field written inside a
  nested object: merging `{ a: { b: 1 } }` with `{ c: 1 }` gave `{ b: 1, c: 1 }`, showing another field. It is now kept
  at its whole path, `{ 'a.b': 1, c: 1 }`. Projections written with dotted paths were right.
- Fix: a `NaN` flag was read as removing its field, where mongod keeps it, so narrowing or removing a field asked for as
  `{ secret: NaN }` left it shown. `NaN` now keeps its field, in `parseProjection` too: `{ a: 0, b: NaN }` is refused.
- Newly refused by `narrowProjection`, `TransformRefused`: a requested `$meta` of `geoNearPoint`, `indexKey`,
  `searchHighlights` or `sortKey`. Each gives other fields' values, so it could show one the narrowing holds back, as a
  computed field could. The scores and `recordId` still pass.
- Newly refused by `removeFromProjection`, `TransformRefused`: a path below an `_id` the projection shows. A keeping
  projection passed over it and went on showing all of `_id`; a removing one refused it already, some as `PathConflict`.
  Below an `_id` the projection hides, it is now taken by both, and changes nothing.
- Newly taken: transforms of a `$project` stage's projection parsed with `variables`, refused as `UndefinedVariable`.
- Faster: the three, and `projectionOf`, look fields up by path rather than comparing every pair, and no longer parse
  what they make. Merging two projections of 4 fields takes 3.8 µs rather than 6, of 40 fields 27 rather than 69;
  narrowing takes as long as it did for a few fields, and less from about 40.

### Changes in 3.4.1

A patch: no export or result changes. `parseUpdate` checks each path for conflicts in time linear in its length, where
it rebuilt the prefix at every segment. A statement of paths sharing a long prefix paid depth squared per path: 50,000
paths 250 segments deep took 23.5 s to parse, and now take 2.8 s. Shallow statements are unchanged.

### Changes in 3.4.0

One new export and wider types, no runtime change. `parseFilter` already took `'number'` where these types now do.

- `QueryBsonType` (new): a type name the `$type` query operator and `$jsonSchema`'s `bsonType` take: a stored type's
  name (`BsonType`), or `'number'`, which mongod matches against `double`, `int`, `long` and `decimal` alike.
  `Filter`'s `$type` and `JsonSchema`'s `bsonType` take it, so `{ amount: { $type: 'number' } }` and
  `{ bsonType: 'number' }` type-check without a cast. `JsonSchema<number>`'s `bsonType` takes `'number'` beside the
  four numeric names; `JsonSchemaInteger`'s does not, where it would let a double through. `BsonType` is unchanged, a
  stored type's name: `$convert`'s `to` takes it, and mongod refuses `'number'` there; `BsonTypeNumeric` has no code
  for it, and aggregation's `$type` never returns it.
- `NumericBsonType`, the `$type` operands that match a number, takes `'number'` too. Code passing a
  `NumericBsonType` on where only a stored type's name fits (`$convert`'s `to`, a `BsonType | BsonTypeNumeric`) no
  longer type-checks.
- `Filter`'s `$type` takes a readonly list, as `bsonType` does: `['number', 'string'] as const`.

Checked against mongod 8.0.17 and 9.0.8 (`test/mongod/more-cases.ts`).

### Changes in 3.3.2

A patch: no export changes. Most of it is `equalityPins(filter, 'mongoSeed')` reporting the seeds mongod inserts, where
3.3.1 reported one it doesn't, or refused or missed one it does. Two changes reach beyond it, through the same compare
of values as mongod sees them: a `$jsonSchema` `enum` that `parseFilter` now refuses, and specs `mergeProjections` and
`narrowProjection` now take as one. Each is listed below as what it is. Checked against mongod 8.0.17 and 9.0.8
(`test/mongod/later-cases.ts`).

- Fix: seed values compared with BSON strictness, where `undefined` and `null` differ, but the driver sends `undefined`
  as `null` (its `ignoreUndefined` off), so mongod reads them as one value. `{ name: { $in: [undefined, null] } }` and
  `{ $or: [{ name: undefined }, { name: null }] }` seeded nothing here, where mongod seeds `name: null`; so did
  `{ a: { $in: [{ b: undefined }, { b: null }] } }`, where it seeds `a: { b: null }`. Seed values now compare as
  sent: `undefined` the same as `null`, and as nothing else, so `{ $in: [{ b: undefined }, {}] }` still seeds nothing.
  bson writes a DBRef's `$id` and fields with a key holding `undefined` left out, so there it is the same as no key:
  `$in: [DBRef(x: undefined), DBRef()]` and `$in: [DBRef('c', { k: undefined }), DBRef('c', {})]` now seed the
  DBRef, and `$in: [DBRef(x: undefined), DBRef(x: null)]` and `$in: [DBRef('c', { k: undefined }), DBRef('c', { k: null })]`
  seed nothing, as mongod does.
- Fix: a `Map` compared only by identity, so `$in: [Map(b: 1), Map(b: 1)]` seeded nothing, where mongod seeds
  `a: { b: 1 }`. A `Map` whose keys are all strings now compares as the document of its entries, in order, with a
  `Map` or a plain object. Any other `Map` is the same as itself alone: the driver refuses to send it.
- Fix: a `BSONRegExp` was seeded where a `RegExp` is not (`{ a: BSONRegExp }`, `$in` and `$all` of one, an `$or` of
  it twice). mongod seeds nothing from either; nor does `mongoSeed` now.
- `mongoSeed` reports each `undefined` in a seed, in a list, a `Map` or a plain object at any depth, as the `null`
  mongod seeds: `{ name: undefined }`, `{ name: { $eq: undefined } }`, `{ name: { $in: [undefined] } }`,
  `{ name: { $all: [undefined] } }` and the same in `$and` or a single-arm `$or` gave `value: undefined`, and now give
  `value: null`; `{ a: { b: undefined } }` gave `{ b: undefined }`, and now gives a copy, `{ b: null }`. A seed holding
  no `undefined` is still the tree's own value, by identity, and so is a BSON value (a DBRef, a Code), which the
  driver sends as mongod seeds it. Code that told a seeded `undefined` from a seeded `null`, or left an `undefined`
  seed out as no seed, now sees `null` there, as the row mongod inserts holds it. The reading assumes the driver's
  default, `ignoreUndefined` off: see Queries.
- Newly refused, `MatchedTwice`, as mongod refuses them (code 54): a filter whose `$in` of `undefined` and `null` now
  seeds `null` beside another pin of the path or one below it, which 3.3.1 read as seeding the other pin alone:
  `{ name: { $eq: null, $in: [undefined, null] } }`, `{ name: { $all: [null], $in: [undefined, null] } }` and
  `{ 'a': { $in: [undefined, null] }, 'a.b': 1 }`. The same holds for an `$or` that now seeds, beside a pin of its
  path. What 3.3.1 refused is refused still, as `{ $and: [{ name: undefined }, { name: null }] }` and
  `{ name: { $all: [undefined, null] } }`.
- `everyRow` and `topLevel` are unchanged: an `undefined` pins nothing there.
- Newly refused by `parseFilter`, as mongod refuses it (duplicate values): a `$jsonSchema` `enum` holding a `Map` of
  string keys and the same document, its keys in any order, at any depth: `[Map(a, b), { a, b }]`,
  `[Map(a, b), { b, a }]`, `[Map(a, b), Map(b, a)]`, `[{ x: Map(a, b) }, { x: Map(b, a) }]`. 3.3.1 took them. The
  enum still compares with BSON strictness, not as sent, so `[{ a: undefined }, { a: null }]` is taken, as in 3.3.1,
  though mongod refuses it.
- Newly taken by `mergeProjections` and `narrowProjection`: two specs alike but for a `Map` of string keys and the
  document of its entries in the same order are one spec, where 3.3.1 refused them (`TransformRefused`).

### Changes in 3.3.1

- Fix: `mapValues(tree, match, map, { expr: true })` reached an `$expr`'s constants only through list and single-argument
  operators, so a comparison inside a named argument went unmapped: `$cond`'s object form (`if`, `then`, `else`),
  `$switch` (each branch's `case` and `then`, `default`), `$let` (`vars`, `in`), `$filter` (`input`, `cond`, `limit`),
  `$map` (`input`, `in`), `$reduce` (`input`, `initialValue`, `in`), and every other operator's named arguments
  (`$convert`, `$function`'s `args`, `$getField`, `$zip`'s `inputs`, the date operators, ...). Each now reaches them, and
  offers a constant there with the operator, path and context it has in list form:
  `{ $cond: { if: { $eq: ['$account', id] }, ... } }` offers `id` as `{ $cond: [{ $eq: ['$account', id] }, ...] }`
  does. An argument that isn't evaluated (`$function`'s `body`, `$sortArray`'s `sortBy`, `as`) is kept. Where `$let`,
  `$map` or `$filter` rebinds `CURRENT`, a `'$path'` (or `'$$CURRENT.path'`) reads the bound value, not the row, so only
  `'$$ROOT.path'` pairs there. A comparison on the other side of a matched one, which the walk skipped, is reached
  too: `{ $eq: ['$flag', { $eq: ['$account', id] }] }` with both fields matched. Still out of reach: a constant bound
  to a variable and compared later (`$let: { vars: { x: id }, in: { $eq: ['$account', '$$x'] } }`), one compared
  through a computed value (`{ $eq: ['$account', { $cond: [c, id, other] }] }`), and a field read through a variable
  (`'$$this.account'`), or under any rebinding of `CURRENT`, even `vars: { CURRENT: '$$ROOT' }`, which pairs nothing
  there rather than guess. The same tree still comes back when nothing changes. A constant document read from a `Map`
  is offered as a plain object, so digit-like keys come first; mapped, it is written back in that order, which a whole
  comparison with a stored document of the other order no longer matches.
- Fix: `mapValues` with `{ expr: true }` offered a constant only from a value or a `$literal`, and walked only `$in`'s
  right-hand list item by item, so a bare list or document of constants compared with a matched field was never
  offered: `{ $eq: ['$accounts', [x, y]] }`, `{ $ne: ['$subject', { id, namespace: 'n' }] }`,
  `{ $in: ['$subject', [{ id, namespace: 'n' }]] }`, `{ $in: [{ product, qty: 1 }, '$lines'] }`. A list or document
  of nothing but constants, at any depth, is now offered whole, at the paired path, as its `$literal` would be (a
  document as a plain object); `$in`'s right-hand list is still offered item by item, each item whole. One holding
  anything else is walked as before. A mapped value is written back as any mapped constant is: bare, re-read as a
  list or document of constants, or in `$literal` where it would read as an expression (a `$`-string, a key starting
  with `$` or holding a dot). The node is kept where the value comes back unchanged.

### Changes in 3.3.0

Additive: two parse options, read only where given, and one transform, beside one fix. Without them, every parse and
transform gives exactly what 3.2.0 gave, but where the fix below says.

- `parseUpdate(raw, { ignoreUndefined })` and `parseDocument(raw, { ignoreUndefined })` (`DocumentParseOptions`, new)
  read a key holding `undefined` as absent, as the driver's `ignoreUndefined` writes the statement, but in a condition:
  see Parsing. Read in the parse's one copy walk, which tells a condition from a stored value by the clause it sits in:
  with no `undefined` in the statement, the option costs nothing measurable. Checked against mongod 8.0.17 and the
  driver's own `ignoreUndefined: true`, row for row, over drawn statements, `Map`s among them, and refused where the
  driver or mongod refuses (`test/mongod/ignore-undefined.spec.ts`). A tree read so keeps it
  (`TreeOptions.ignoreUndefined`): `setEntry`, `moveEntry` and `mapValues` read what they add so too, and refuse an
  entry's whole value, or a document's `_id`, left `undefined`. An option that is no boolean is a `TypeError`.
- `parseUpdate(raw, { flatten })` (`FlattenTest`, new) reads objects `$set` and `$setOnInsert` write as the fields they
  hold, in their place and order, before the paths are checked against one another: see Parsing. A key no path can
  name, or digits but a record's key or a declared field, in an object it takes is refused. A `flatten` that is no function, or answers
  anything but a boolean, is a `TypeError`.
- `removeValues(tree, match, test)` (`RemoveTest`, new) takes keys and list elements out of what an update stores or a
  document holds, children before what holds them, so one pass is stable: see Structural transforms. A document's
  `_id` it would take is refused, as `mapValues` refuses one mapped to `undefined`. `mapValues` on a pipeline read with
  `ignoreUndefined` keeps `undefined` in a constant it maps, as the parse reads a pipeline as given.
- Fix: the emptied-arm rule of `replaceClauses` and `withoutOperator` counted an arm the walk took nothing from as
  emptied when it held no clause, so a caller's own `{}` arm beside a changed one emptied its logical: 3.1.0 and 3.2.0
  refused `{ $nor: [{}, { isFull: true }] }` and `{ $nor: [{ $or: [{}, { isFull: true }] }] }` with `isFull` replaced
  (`A $nor arm left with no clause would match no row`), valid filters both. Now an arm is emptied only where the walk
  took a clause from it, directly or through an arm below it that it emptied, and what is left matches every row; an
  arm it took nothing from stays as it was, `{}` included. Still refused: a changed arm left holding only `$and`s or
  `$or`s of such arms, as `withoutOperator({ $nor: [{ $and: [{}, { $expr: X }] }] }, '$expr')`. The one change of
  shape, the same rows matched: `{ $or: [{ a: 1, b: 1 }, {}] }` with `a` dropped gives `{ $or: [{ b: 1 }, {}] }`, where
  3.1.0 dropped the `$or` and gave `{}`. What a later call does with it can differ: `or()` with an empty filter returns
  `{}`, so `or(parseFilter({ $text: … }), result)` gave `{}` in 3.1.0 and now refuses `$text` under `$or`
  (`RefusedPlan`), and a check for no clauses now finds one. Without `{ and }`, both transforms mean what 3.1.0 meant everywhere, and give
  what it gave but where an untouched `{}` arm sits beside a changed one (`test/parity-3.1.0.spec.ts`).
- Fix: a field named `''` is a segment of its own, told from the row's root by its segments, never by its spelling.
  Since 2.0, a path below one dropped it: the clauses of `{ '': { $elemMatch: { x: 1 } } }` read at `x`, so a matcher of
  the top-level `x` reached into the element filter (`replaceClauses`, `mapValues`, and the queries' paths), and a
  document's `{ '': { _id } }` read as the row's `_id`. Such a path now spells it (`.x`, segments `''` and `x`). A filter
  on `''` no longer reads as reading the whole row (`filterReads`), and `mapValues` reaches a document's top-level
  field `''`. `mapPaths` moving the list a `$pull` reads by an element field `''` is refused (`TransformRefused`): no
  update path can spell it.

### Changes in 3.2.0

Additive: no existing signature or behaviour changes but `and()`'s and `or()`'s speed. Without `{ and }`,
`replaceClauses` and `withoutOperator` give exactly what 3.1.0 gave, refusals and result shapes alike.

- `replaceClauses`' `replace` may return `{ and: filters }` (its type `AndedFilters`, new): the clause drops out and
  `filters` are ANDed into the object holding it, each whole as an arm of the object's `$and` (appended to the one it
  holds, or one put where the first such clause sat). The object then matches what it matched without the clause, and
  each filter. A filter holding `$and`, `$or`, `$expr` or a field the object names lands in an arm of its own, so no
  key meets another (where a list of clauses returned in its place is refused, `PathConflict`, for naming one key
  twice). Each arm is parsed where it lands, as a returned clause is: read as the tree was, held to its depth and the
  planner's rules. An empty filter adds nothing to the AND and is dropped: `{ and: [{}] }` and `{ and: [] }` drop the
  clause as `null` does (an `$or` arm left empty drops the `$or`, a `$nor` arm is refused).
  - `and` that is no list, or lists anything but a filter tree a parse or transform made (one spread, built or cloned,
    or of another major), is a `TypeError`, with the words `and()` refuses one in.
  - A `replace` returning anything but a clause, a list of clauses, `{ and }`, `null` or `undefined` is a
    `replaceClauses:` `TypeError` naming what it got: a string, a number, a boolean, an object with neither `kind` nor
    `and`. A filter tree returned bare is told it goes in `{ and: [filter] }`, and `{ and }` inside a list that it
    goes alone.
  - `AndedFilters` holds no `kind`: a value with one is a clause, by its type and at run time.
- A filter on a field that may be missing takes `null`, as Mongo matches a missing field by `null`: the shorthand
  `{ x: null }`, `$eq: null`, `$ne: null`, and `null` in `$in` and `$nin` type-check where a row may hold no value at
  the path. That is where a key on the way, the last included, is optional or nullable (`x?: T`, or `'a.b'` with
  `a?: { b: T }`), a key of a record or index signature (`'rec.k'` with `rec: Record<string, number>`), a key some
  member of a union lacks, or an array position (`'lines.5.qty'`, `'tags.0'`), which may lie past the end; a tuple of
  fixed length (`loc: [number, number]`) has each of its positions. A path through required keys alone takes no `null`
  it didn't; only `null` is added (no `undefined`), and no other operator changes. Paths name a tuple's positions as
  `${number}`, and a key declared beside a string index signature by the signature's `${string}`, so a tuple with an
  optional or rest part takes `null` at every position, and a declared key beside an index signature takes it too. `Condition` and `FilterOperators` take an optional third and second type parameter, `TNull`, the `null` they
  take (by default where `T` holds `undefined`). Types only: the parse always took these.
- `and()` and `or()` read each filter's height from its tree rather than writing the filter out and walking it: a
  parse keeps the height its depth check measured, and a node a transform rebuilt is measured from its parts, each
  measured once. The refusals are 3.1.0's, at the same depths, with the same `NestingDepth` error. On a 2,000-value
  `$in`, `and()` falls from about 30 µs to 2 µs; on an `$or` five levels deep with four arms in each (1,024 leaves), from
  about 450 µs to 30 µs, what is left being the planner's check (`scripts/bench-and.ts`).

### Changes in 3.1.0

Additive: one walk of every clause of a filter, and the reads of one clause of it, so a caller judging a filter clause
by clause needs neither a second walk nor a re-parse. No existing signature changes.

- `filterClauses(filter, options?)` (new), with its entry type `ClauseAt`: every clause of a filter in the filter's key
  order, a logical clause before its arms' clauses, a field before the clauses of the element filters its condition
  holds (`$elemMatch` in either form, inside `$all` and `$not` too). `$expr`, `$where`, `$text`, `$jsonSchema`,
  `$comment`, `$sampleRate` and deferred clauses take their place among the fields, which `fieldConditions` doesn't
  give. Each entry is discriminated by `kind`, its clause's, so a `switch` narrows `clause` and `path` together; `path`
  is a field or deferred clause's path from the root, `base` the array path an element filter is read below, `context`
  the logical steps above it. `through: 'and'` passes over the arms of `$or` and `$nor`, as `fieldConditions` does.
  - Its `field` entries are `fieldConditions`', in order.
  - `opaqueNodes` gives, in order, the clauses of its `operator` entries but `$comment` and `$sampleRate` (which read
    nothing), of its `deferred` entries, and of its `expr` entries whose reads can't be checked (`isUncheckable`).
  - It takes an array filter (`parseArrayFilters`' entries, a parsed update's `arrayFilters`) as well as a filter, walked
    as its filter, its paths starting with its identifier. `fieldConditions`, `filterReads`, `opaqueNodes` and the other
    filter queries still take a filter only, and refuse an array filter.
- `clauseReads(at)` (new): what an entry `filterClauses` gave reads, as `filterReads` reads it in its filter: the clause
  with what it holds (a logical clause's arms, all of them, a field's element filters), at the base and context the
  entry carries. An `$expr` inside a parsed tree is read without parsing `{ $expr }` alone (`reads` takes only a parsed
  expression's root, and an `$expr` clause's expression is a sub-tree), and without searching the filter for the
  clause. Anything but an entry `filterClauses` gave (one built, spread or copied, or given by another installed copy
  of mongo-typed: unlike a tree's brand, an entry's is not shared between copies) is a `TypeError`:
  `clauseReads: expected an entry filterClauses gave, got <what>`. Every entry read alone gives, together, what
  `filterReads` gives the whole filter.

### Changes in 3.0.1

A list given as something other than a list used to throw a raw `TypeError` (`options.arrayFilters?.map is not a
function`, `renames.entries is not a function`), or was silently ignored, or read letter by letter. Each is now refused
by name.

Where the list is part of the clause mongod judges, it is a `ClauseError` `InvalidClause`, path `arrayFilters`,
`arrayFilters must be a list, got <type>`:

- `parseUpdate`'s `arrayFilters` (`modelClauses`' too), as `parseArrayFilters` already refused it. mongod refuses it
  with `TypeMismatch`. It is checked after the statement's shape and before anything else in the statement: mongod
  checks an update's fields in the order the command lists them, and the driver writes `u` before `arrayFilters`.
  `null` still reads as none, as mongod reads it.

Where the list is the caller's option or argument, it is a `TypeError`, a programmer's mistake, never a `ClauseError`:
`<function>: expected <name> to be a list, got <kind>`, or for a list with holes `<function>: expected <name> to be a
list without holes, found one at <index>`.

- Every parse's `variables` (`modelClauses`' too). `null` reads as none. It is read before the clause, so a bad
  `variables` is reported before anything wrong in the clause. Holes were a `ClauseError` `SparseArray` at `variables`.
- `filterCodec`'s `forbiddenPaths`, which forbade nothing when given an object. `null` reads as none. Holes were a
  `ClauseError` `SparseArray` at `paths`.
- `pathMatcher(paths)` (`modelClauses`' too). `null` is refused. Holes were a `ClauseError` `SparseArray` at `paths`.
- `projectionOf(paths)` and `mapPaths(tree, renames)`. `null` is refused. Holes threw a raw `TypeError`.
- The `paths` of `mongo-typed/testing`'s arbitraries. `null` reads as none. Holes threw a raw `TypeError` where drawn,
  or were skipped.
- `withoutOperator(tree, op)`, only where `op` is neither a name nor iterable (an object, a number):
  `withoutOperator: expected op to be a name or a list, got <kind>`. As in 3.0.0, `null` and `undefined` name none,
  any iterable of names is taken, and holes are skipped.

### Changes in 3.0.0

3.0.0 splits the clause library out of the root entry, and takes keys inside values as mongod does.

#### Entries

The root entry, `mongo-typed`, holds the types and their helpers alone, as before 2.0: the clause library moved to
`mongo-typed/clauses`, and `mongo-typed/zod` to `mongo-typed/clauses/zod` (see Entries). Importing the root no longer
loads the clause parser, which a client bundling the types carried whole or in part. Neither library changes otherwise.

Migrating from 2.x:

- Import every clause symbol from `mongo-typed/clauses` in place of `mongo-typed`: the parsers (`parseFilter`,
  `parseUpdate`, ...), `serialize`, the queries, the transforms, `ClauseError` and `isClauseError`, the operator tables
  (`FILTER_OPERATORS`, `MAX_DEPTH`, `MONGODB_VERSION`, ...) and the tree types (`FilterTree`, `FieldPath`, ...).
  `mongo-typed` no longer exports them, values or types.
- Import `filterCodec`, `modelClauses` and `pathSpace` (and their types) from `mongo-typed/clauses/zod` in place of
  `mongo-typed/zod`, which no longer resolves.
- `Filter`, `Update`, `Expr`, the pipeline and find builders, the BSON and JSON Schema types stay in `mongo-typed`.
  `mongo-typed/testing` is unchanged.
- The subpath entries resolve through `exports` alone: there is no `typesVersions` fallback. TypeScript needs
  `moduleResolution` `node16`, `nodenext` or `bundler` to find `mongo-typed/clauses` and its types (`node`, or `node10`,
  finds neither), and a test runner or bundler must read `exports` (Jest from 28 does, with its default conditions).

#### No side effects

`package.json` says `"sideEffects": false`: no module runs anything at import that a caller relies on (the one store
it keeps on `globalThis`, of what each node was parsed from, serves only the module that keeps it), so a bundler drops
every module an import doesn't reach. `import { isClauseError } from 'mongo-typed/clauses'`, bundled for a browser and
minified by esbuild, is 121 bytes, where it was 10.7 KB.

#### Tree brand 3

The tree brand holds `3`, and the store of what each node was parsed from moved to `Symbol.for('mongo-typed.3.sources')`.
A tree a 2.x copy parsed (brand `2`) is refused here with a `TypeError`, as any other major's is, and a 3.x tree there:
the two read keys inside values, DBRef fields and value paths differently, so neither may read the other's trees.
Parse again, from the clause, where a 2.x copy's tree would cross.

#### Keys in values

A value a clause stores or compares whole may hold `$`-prefixed keys and keys named `__proto__`, `constructor` or
`prototype`, as mongod 8.0 stores and compares them: `$set: { typeData: { constructor: 'Acme', $budget: '50000' } }`
parses. 2.1.0 refused them (`UnsafeKey`, `OperatorSegment`) as a documented decided refusal; 3.0.0 narrows that refusal
to where such a key is a path or a row's field, not data. It reverses a documented refusal, takes more through
`filterCodec`, `untrusted` too, and changes the code of some refusals (below).

- Taken now, at any depth: the values of `$set`, `$setOnInsert`, `$max`, `$min`, `$unset`; a `$push`'s or
  `$addToSet`'s element and those of `$each`; `$pullAll`'s elements and a `$pull`'s value; an inserted document's
  values below its fields; the operands of `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`, `$all`,
  `$exists` and `$comment`; a document or list compared whole, below its own keys; a DBRef holding keys beside `$ref`,
  `$id` and `$db`; a deferred clause's value.
- Taken now, as mongod reads them: a document compared whole holding `$ref` and `$id` beside any keys
  (`{ $ref, $id, $foo }`, `{ $ref, $id, x }`), compared as a DBRef; an `$addToSet` value holding `$each` after
  another key (`{ x: 1, $each: [5] }`), one element, as only a first `$each` makes modifiers there (a `$push` still
  reads `$each` anywhere); an element filter (`$elemMatch`'s, a `$pull`'s) holding `$ref`, `$id` or `$db` at its
  top, each of them a field of the element compared whole (`{ $ref: 'c' }`, `{ x: 1, $ref: 'c', $id: 1 }`). Deeper,
  in an `$and` arm of it (`{ $ref: 'c', $and: [{ $id: 1 }] }`), they are refused as unknown operators. Such a field
  sits at a `valueKey` segment (`a.$id` is `field`, `valueKey`), as no path can name it: `pathMatcher(['a.$id'])`
  refuses the path, a matcher by `within` or by a test of segments reaches it, and `mapPaths` moves it with its
  element.
- Read as mongod reads it, with a tree of another shape: a bare DBRef under `$pull` (`{ $pull: { a: { $ref, $id } } }`)
  is a filter on the element's `$ref` and `$id`, as mongod pulls every element holding them, not an equality to the
  DBRef: its `match` is `{ kind: 'filter' }` now, its clauses at `a.$ref` and `a.$id`. So `mapValues` by
  `pathMatcher(['a'])` no longer reaches the DBRef whole: it reaches nothing there and gives the tree back as it was;
  match `a.$ref` and `a.$id` by their segments to map them.
- Read as mongod reads it: a `$pull`'s object is a condition on the element only led by an operator mongod reads one
  by (`$gt`, `$eq`, `$in`, `$elemMatch`, ...: those `$all` refuses as an element), and holding no DBRef key. Led by
  another `$` key it is a filter on the element's fields, so `{ $not: {…} }`, `{ $maxDistance: 1 }` and `{ $x: 1 }`
  are refused as unknown top-level operators, and `{ $where: '…' }` as "not allowed in this context", as mongod
  refuses them; `{ $gt: 1, $not: {…} }` is a condition, as ever. 2.1.0 read the first two as conditions.
- Still refused, as before: an unsafe or `$`-prefixed path segment (a filter's, an update's, a projection's, an
  `$elemMatch` field's, a `$pull` condition's); a field of those names an expression's document computes (a pipeline's
  `$set`, `$replaceWith`, an object in an expression: write it in `$literal`); a document's own field of those names
  (mongod inserts one, but refuses a `$`-prefixed one in a replacement); a geospatial operand's keys; a document
  compared whole whose own keys mix `$` keys with fields (`MixedOperators`).
- Refused as mongod refuses them:
  - a `$`-prefixed key in a row's `_id`, at any depth: in a document, in a value an update stores there (a pipeline's
    constant included), and in the row an upsert seeds from a filter (`OperatorSegment`). A DBRef's keys alone may sit
    there, as mongod checks them: `$ref` (a string), `$id` straight after it, then `$db` (a string) straight after
    that, if any, other fields after them (`{ $ref, $id, x }`); an update or a seed also takes fields before them
    (`{ x, $ref, $id }`) and holds the DBRef's `$id` to the rule, as mongod does, where an insert stores any `$id`.
  - an `_id` that is a list or a regex, a BSON one too, wherever a row gets it: a document, a value an update or a
    pipeline's constant stores at `_id`, an upsert's seed (`InvalidClause`). A list or a regex below it is stored.
    A `$push` or `$addToSet` onto `_id` itself, which would make it a list, is refused as mongod refuses it whatever
    the row; below it (`_id.k`), an element holding a `$` key is.
  - a `$in` or `$nin` element led by a `$` key unless it holds `$ref` and `$id` (`InvalidOperand`, "cannot nest $
    under $in").
  - an `$all` element led by an operator mongod reads it as (`$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`,
    `$nin`, `$all`, `$exists`, `$regex`, `$options`, `$size`, `$type`, `$mod`, the `$bits*`, the geospatial ones, the
    nineteen internal ones mongod 8.0.17 refuses there (`$_internalExprEq`, `$_internalSchemaType`, ...), and
    `$elemMatch` beside values; `InvalidOperand`, "no $ expressions in $all"). `$not`, `$maxDistance`, `$where`, other
    `$_internal` names and other `$` keys lead a value, as mongod takes them.
- Refused by decision:
  - an `$all` match (its elements led by `$elemMatch`) whose element holds keys beside `$elemMatch`
    (`[{ $elemMatch: {…}, x: 1 }]`, `[{ $elemMatch: {…}, $gt: 1 }]`): mongod takes it and drops them, so the parse
    refuses it (`MixedOperators`) rather than read what a transform would lose.
  - as a document's own fields are, a `$replaceWith` or `$replaceRoot` constant (`$literal`, or one `$mergeObjects`
    merges) naming a field of the row `__proto__`, `constructor`, `prototype` or with a leading `$`.
- A pipeline's rules see its constants only: the `_id` rule and the row's own fields are checked where a stage stores
  a constant (`$literal`, a document of constants, `$mergeObjects` of them). A value computed when the stage runs
  (`$ifNull`, `$cond`, `$let`, `$setField`, `$arrayToObject`, a nested `$mergeObjects`) isn't, as the parse can't know
  it: mongod refuses the `_id` one there.
- An update's array filters are checked before its statement, as mongod checks them: a fault of their own (an
  identifier, an operator, two filters of one identifier) is the refusal, though the statement has one too.
- Such a key is kept as its own data property, never set through an object's prototype: a parse, `serialize`,
  `canonical`, `mapValues`, the queries and `cloneClause` give back `JSON.parse('{"__proto__": {"x": 1}}')` with
  `__proto__` an own key, and no object's prototype changes.
- `mapValues` keeps a mapped value a value: a filter's value compared whole that would read as operators goes back
  under `$eq`, as does any document mapped into a `$pull`'s condition, a DBRef too; a DBRef's own field (`a.$ref`) takes
  any value as it is, compared whole; a `$push` value holding `$each`, or
  an `$addToSet` one led by it, as `{ $each: [value] }`; a pipeline constant holding an unsafe key in `$literal`. It
  refuses what the parse refuses there: a `$in` element led by a `$` key, an `$all` element led by an operator, and
  an `_id` the parse refuses, checked whole where a value lands in it (a DBRef's keys go by their places there, so
  mapping `_id.$ref` to `5` is refused, and on a document mapping `_id.$id` to `{ $y: 1 }` is taken, as an insert
  stores it).
- A key inside a value no path can name (empty, `$`-prefixed, dotted, `__proto__`, `constructor` or `prototype`) is a
  segment of a new kind, `valueKey`, wherever a value's paths are handed out: the queries' `expand` (`storedValues`,
  `comparisons`), `valuesAt`, `documentValues`, and the paths `mapValues` matches inside a value. Its `raw` spells the
  key as it is, so it reads back as no path; a parsed path holds none, so a `pathMatcher` of paths matches one only by
  `within`. A document's top-level key with a dot (`{ 'a.b': 1 }`) is one too. A path's `field` and `raw` join its
  text as any other's, so `{ a: { 'b.c': 1 } }` gives `a.b.c`, the same as the path `a.b.c`: tell a value's keys from
  a path by its `segments`, never by `field` or `raw`. This widens the exported `Segment` type: code switching over
  `Segment['kind']` exhaustively must add the case.
- `mongo-typed/testing` adds `arbKeyedValue`, values whose objects hold those keys, `__proto__` as an own key among
  them. It is opt-in (pass it as `values`, or place it yourself); `arbValue` and every arbitrary's default draws are
  unchanged, but for `arbUpdate`, which no longer draws an update storing a list or a regex at `_id`, or pushing onto
  it (under one in a hundred of its draws), as those are no valid update now.
- A parse of a typical update costs about a fifth less: a stored value's keys are no longer walked.

Refusals that change for a clause 2.1.0 refused too, by what it holds, code and path (an API that maps either to its
own error keys sees these):

| What the clause holds | 2.1.0 | 3.0.0 |
|---|---|---|
| a `$in` or `$nin` element led by a `$` key, not a DBRef (a `$pull`'s too) | `OperatorSegment` at `a.$in.1.$gt` | `InvalidOperand` at `a.$in.1` |
| an `$all` element led by an operator | `OperatorSegment` at the key | `InvalidOperand` at `a.$all.1` |
| an `$all` match's element holding keys beside `$elemMatch` | `OperatorSegment` at `a.$all.0.$elemMatch` | `MixedOperators` at `a.$all.0` |
| a value in a row's `_id` holding an unsafe key and a `$` key (a document's, an update's, a seed's) | `UnsafeKey` at `_id.constructor` | `OperatorSegment` at `_id.constructor.$x` |
| a value in a row's `_id` holding a DBRef's keys and others (`{ $ref: [], name: {…}, $id }` and the like) | `MixedOperators` or `UnknownOperator` | `OperatorSegment` |
| a seed's `$eq` value holding a `$` key in `_id` | `OperatorSegment` at `_id.k.$eq.a.$x` | `OperatorSegment` at `_id.k.a.$x`, the row's path |
| an `$addToSet` value of a key then `$each`, stored in `_id`, which now reads as one element | `InvalidOperand` at `_id.k` | `OperatorSegment` at `_id.k.$each` |
| a value holding an unsafe key, and refused for something else too | `UnsafeKey` | that refusal's code (`UnknownOperator`, `InvalidOperand`, ...) |
| a value holding a `$` key, and refused for something else too | `OperatorSegment` | that refusal's code |
| an update whose array filters and statement are both at fault | the statement's code and path | the array filters' (`arrayFilters.0`) |
| `mapValues` mapping a value to one the site can't take (an `$all` element to `{ $gt: 1 }`) | `OperatorSegment` at `a.$gt` | `InvalidOperand` at `a` |
| an element filter holding a DBRef's keys beside a `$`-prefixed one (`{ $ref: 'c', $gt: 1 }`), refused as mongod refuses it in `$elemMatch`; in a `$pull`, mongod takes `{ $gt, $ref, $id }` as an equality to the whole document, which the parse still refuses | `MixedOperators` | `UnknownOperator` |
| a `$pull` of `{ $where: '…' }` | `InvalidClause`, "can only be applied to the top-level document" | `InvalidClause`, "not allowed in this context" |

Newly refused, which 2.1.0 took, each at a path naming its stage (`0.$replaceWith.constructor`,
`1.$set._id.k.$x`, `0.$replaceRoot.newRoot.$x`): a pipeline constant holding a `$` key in `_id`, or replacing the row
with a field named `__proto__`, `constructor` or `prototype` or led by `$`. Newly refused too: an `_id` DBRef whose keys
sit out of mongod's places (`{ $id, $ref }`, `{ $ref, x, $id }`, `{ $db, $ref, $id }`), or whose `$ref` or `$db` isn't a
string; an update's or a seed's `_id` DBRef whose `$id` holds a `$` key; an `_id` of a list or a regex that an update,
a pipeline's constant or a seed stores (`$setOnInsert: { _id: [1] }`), a `$push` or `$addToSet` onto `_id`, and a
BSON regex as a document's `_id`; a
`$pull` of `{ $not: {…} }` or `{ $maxDistance: 1 }`, as above.

### Changes in 2.1.0

Two additions. A call that names neither reads, writes and refuses as in 2.0.1; the calls that do are below.

- `FilterDefer.spare(path, prefix)` leaves a clause below a deferred prefix to be read as ever, by the filter's
  schema: a key the row stores below the prefix (see Sparing a key the row stores).
- `deferredParts(filter, options)` takes `order` (`'depth'`, the default, or `'breadth'`) and `merge` (`'and'`, the
  default, or `'firstPlain'`), typed `DeferredPartsOptions` (see How the parts are written).
- Call shapes 2.0.1 ignored, which 2.1 reads, and refuses where they aren't its options (a `TypeError`):
  - a `spare` key on `defer`. 2.0.1 never read it. 2.1 reads it as the parse starts, and again for each clause the
    parse might defer, so a getter there runs where 2.0.1 never ran one. It calls a function there, and refuses
    anything else but `undefined` (`null`, a string, an object, …) and a function's answer that isn't a boolean.
  - a second argument to `deferredParts`. 2.0.1 ignored it. 2.1 refuses one that is neither `undefined` nor an
    object other than an array: `null`, a number, a string, an array, a function. So `deferredParts(tree, null)` and
    `filters.map(deferredParts)` (the index as second argument) now throw. It refuses an `order` or `merge` it
    doesn't name, too. An object naming neither reads as 2.0.1 did.
- The types say so too: `filters.map(deferredParts)` no longer type-checks (an index is no `DeferredPartsOptions`),
  and a `defer` whose `spare` is anything but a test of two paths no longer fits `FilterDefer`.
- `deferredParts` costs about half what it did: the same parts, built without a closure per call.

### Changes in 2.0.1

- A function that takes a tree refuses anything but a root the library made: a tree spread, built by hand or cloned,
  a sub-tree, and a branded root of a kind it doesn't know are refused with a `TypeError`. 2.0.0 serialised a spread
  or hand-built root from its parts, and `serialize` of a plain clause returned `undefined`: a filter that matched
  every row, a projection that showed the whole row. It is a patch because what it removes is that fail-open itself:
  a tree built by hand is indistinguishable from a plain object of a tree's shape, so the one can't be kept without
  the other. Edit a tree through the transforms, or serialise, edit the plain clause and parse it again.
- Added, to read inside a tree from its root: `storedValues`' `expression` entries carry `reads`, and
  `projectionReads(projection)`. `StoredValue` is a union by `kind` (`StoredExpression`, `StoredGiven`, `StoredMove`);
  a field one kind lacks is `undefined` on it, so code reading 2.0.0's `StoredValue` still compiles.
- An update's array filters from a 2.0.0 copy, the `null`s and `undefined`s it passed over included, are still read.
- A parse refuses a tree, of any grammar or copy, at its top or anywhere it reads clause data (an `$or` arm, an
  operand, an array filter, a projection's spec), with a `TypeError`: 2.0.0 read a tree's own fields (`clauses`,
  `kind`, `entries`) as a clause no one wrote. So do `modelClauses`' parses, `filterCodec`'s decode and encode (a throw,
  not an issue), and a transform reading what it is handed (`mapValues`' map, `setEntry`, `replaceClauses`). A plain
  clause on fields named `kind` or `clauses` is data, as ever.

### Breaking changes from 1.x

- `objFilter` (`mongo-typed/zod`, `mongo-typed/clauses/zod` from 3.0) is `filterCodec`; its `forbiddenFields` option is `forbiddenPaths`. With it, every
  `$expr` is refused, as before, and `$text` taken, as before; a filter mixing operators with fields, an unknown
  operator, an unsafe or `$`-prefixed segment, or a top-level `__proto__` is now refused, as are the operands mongod
  8.0 refuses.
- The types `ObjFilterOptions` and `ObjFilterSchema` are `FilterCodecOptions` and `FilterCodecSchema`.
- `filterPaths` and `mapFilterValues` are removed, with their types `FilterOperand` and `FilterValueOperator`: use
  `parseFilter` with `fieldConditions` and `mapValues`.

## Status

- Filter types — stable
- Update types — stable
- Aggregation pipeline — stable
- Find / FindById builders — stable
- Clause parsing, queries and transforms (`mongo-typed/clauses`, `mongo-typed/clauses/zod`), `mongo-typed/testing` — new in 2.0, their own entries from 3.0
- Actively maintained

## Contributing

Contributions and suggestions are welcome! Please open issues or PRs.

## License

MIT
