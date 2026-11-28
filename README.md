# mongo-typed

TypeScript utility types for building strongly-typed MongoDB filters, updates, and aggregation pipelines — without adding dependencies.

## Overview

`mongo-typed` provides type-safe MongoDB-style query, update, and aggregation utilities in TypeScript. It is designed to assist with building fully-typed data repository layers or services that interact with MongoDB-like syntax, without relying on external libraries or runtime packages.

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

// Usage in a repository
class UserRepository {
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

## Clauses (2.0)

Beside the types, 2.0 reads Mongo clauses at run time: a filter, an update (operators or a pipeline), a projection, an
aggregation expression or a document is parsed into a typed tree, as mongod 8.0 reads it. Queries ask what a tree
reads, writes or pins; transforms map its values and give back a tree that serialises exactly as given where
untouched. The operator tables are MongoDB 8.0's documented ones, checked against mongod 8.0.17 (`MONGODB_VERSION`).

### Parsing

```ts
import { parseDocument, parseExpression, parseFilter, parseProjection, parseUpdate, serialize } from 'mongo-typed';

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
  depth (`UpdateParseOptions`).
- `parseProjection(raw, { grammar: 'aggregation' })` reads a `$project` stage's projection; the default is a find's.
- `parseArrayFilters(raw)` reads an update's `arrayFilters` on their own, with every refusal that needs no statement
  (each an object with one valid, distinct identifier, of the array-filter grammar, within its depth; a `null` or `undefined` one
  passed over, as mongod does, a `skipped` entry in its place). `serializeArrayFilters(entries)` writes the list back
  exactly, `null`s and `undefined`s where they were. An identifier
  no filter defines, or a filter no path uses, needs the statement: `parseUpdate` refuses those.

A parse refuses what mongod refuses, and more by decision: an object mixing operators with fields, `__proto__`,
`constructor` and `prototype` keys and segments, `$`-prefixed segments and value keys outside a DBRef, positional
segments outside an update, and unknown operators. `canonical(tree)` rebuilds a tree from its parts; `and()` and `or()`
fold filters, refusing a fold mongod's planner would refuse.

### Queries

- `fieldConditions(filter)`, `conditionLeaves(filter)`, `comparisons(filter, match?, { expand })`, `filterReads(filter)`,
  `opaqueNodes(filter)`: what a filter names, compares and reads, `$expr` and `$elemMatch` included.
- `equalityPins(filter, mode)` and `pinnedId(filter)`: what a filter pins its paths to: the row an upsert seeds
  (`mongoSeed`), what every matched row holds (`everyRow`), or top-level equalities (`topLevel`).
- `writes(update)` and `storedValues(update, { expand })`: every path an update writes, and every value it stores there,
  pipeline constants included. A whole-row stage writes an empty path.
- `reads(expression)`: the paths an expression reads, and whether it may read others only when it runs.
- `documentValues(document)` and `valuesAt(value, at, match)`: the values a document or a stored value holds, by path.
- `pathMatcher(paths, { relation })`: matches paths field by field, positions and indexes left out, by `exact` (the
  default), `within`, `covers` or `overlaps`.

### Transforms

`mapValues(tree, match, map, options?)` and `mapValuesAsync(...)` replace each value at a path `match` matches: a
filter's operands (its `$expr` constants with `{ expr: true }`), an update's stored values and every constant a pipeline
stores, a document's values. A mapped value goes back as a constant, wrapped in `$literal` where it would read as an
expression; a mapping that would change an operator's meaning (a value turned into a pattern) is refused. A transform
matches by `exact` or `within` only, and visits a node a value shares once per place it sits.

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
| `OperatorSegment` | a `$`-prefixed segment or value key |
| `PathConflict` | two update paths that conflict |
| `PipelineField`, `PipelineStage` | a pipeline field or stage an update refuses |
| `PositionalCount` | more than one `$` in an update path |
| `PositionalInFilter` | a positional segment outside an update |
| `RefusedPlan` | a filter mongod's planner refuses: two `$near`s, `$near` under `$or`, two `$text`s, `$text` beside `$near` |
| `RenameTarget` | a `$rename` target mongod refuses |
| `SparseArray` | a list with holes, which BSON can't hold |
| `UndefinedVariable` | a variable no scope defines |
| `UnknownOperator` | an operator MongoDB 8.0 doesn't document |
| `UnsafeKey` | `__proto__`, `constructor` or `prototype` |

`MAX_DEPTH` holds the depth each grammar may nest to, each object and list a level, as mongod 8.0.17 takes it: a filter
or projection 200, an update document 198, an array filter 197, a document 180, an expression 200 (each operator two
levels, its argument list counted).

### `mongo-typed/zod`

Needs `zod` (an optional peer).

```ts
import { filterCodec, modelClauses, pathSpace } from 'mongo-typed/zod';

const clauses = modelClauses(User); // every parser above, reading paths by the model
clauses.parseFilter({ 'labels.2024': 'x' }); // a record key, not a position

const where = filterCodec(User, { forbiddenPaths: ['password'], untrusted: true });
where.parse({ createdAt: { $gte: '2026-10-01T00:00:00.000Z' } }); // the ISO string decoded to a Date
```

`filterCodec(model, options)` is a Zod codec for a filter on `model`: decoding parses it by the model, refusing what the
parse refuses, and converts each value by its field's codec (an ISO string to a `Date` for a `z.date()` field); encoding
goes back. Whatever goes wrong is an issue, never a throw. `forbiddenPaths` refuses a filter naming those paths, below
them, through `$elemMatch` or inside a value compared whole, and refuses `$expr`, `$where` and `$jsonSchema`, which
name fields where they can't be checked. `untrusted` refuses operators that run code, and anything but plain data.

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

Needs `fast-check` (an optional peer).

- `arbFilter`, `arbUpdate`, `arbProjection`, `arbExpression`, `arbDocument`, `arbPath` and `arbValue`: fast-check
  arbitraries of valid clauses in every form mongod takes, drawn from a model's `pathSpace` and your `values` when
  given; `arbInvalid()` draws clauses a parse must refuse, with their codes.
- `differential(oldFn, newFn, arbitrary, options)` and `differentialAsync(...)`: run two implementations on the same
  inputs and report each difference not allowed by name.
- `parseRefusals(names?)`: the decided refusals a parse makes (mixed operators, unsafe keys and `$` segments,
  unknown operators, operand shape and arity, refused plans, depth, a top-level `__proto__`, sparse lists), as
  `differential`'s `allow` entries matched by `ClauseError` code, with `PARSE_REFUSAL_SEEDS` reaching each.
- `isSameClause`, `cloneClause`, `bsonStandIn`, `VALID_SEEDS` and `INVALID_SEEDS`.

### Breaking changes from 1.x

- `objFilter` (`mongo-typed/zod`) is `filterCodec`; its `forbiddenFields` option is `forbiddenPaths`. With it, every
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
- Clause parsing, queries and transforms, `mongo-typed/zod`, `mongo-typed/testing` — new in 2.0
- Actively maintained

## Contributing

Contributions and suggestions are welcome! Please open issues or PRs.

## License

MIT
