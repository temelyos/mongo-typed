import { BsonTypeNumeric, IntegerType, QueryBsonType } from './bson-types.js';
import { DotNotation, DotPathValue } from './dot-notation.js';
import { Expr } from './expr.js';
import { GeoJson, GeoJsonMultiPolygon, GeoJsonPoint, GeoJsonPolygon } from './geo-json.js';
import { DeepPartialButId, Identifiable } from './identifiable.js';
import { JsonSchema } from './json-schema/index.js';
import { DeepPartial, MaybeReadonlyArray } from './types.js';

export declare type AlternativeTypes<T, TPartial extends boolean = false> =
	T extends string
		? RegExp | T
		: T extends object
			? TPartial extends true
				? T extends Identifiable ? DeepPartialButId<T> : DeepPartial<T>
				: T
			: T;

export declare type BitwiseFilter = number /** BinData bit mask */ | ReadonlyArray<number>;

/**
 * What a field holding `T` may be compared with. `TNull` is the `null` it takes beside, for a value that may be
 * missing: by default where `T` holds `undefined`; `ObjFilter` passes it for a path that may be missing besides.
 */
export declare type Condition<T, TPartial extends boolean = false, TNull = MissingAsNull<T>> =
	AlternativeTypes<T, TPartial> | FilterOperators<T, TNull>
	| (NonNullable<T> extends ReadonlyArray<infer U> ? AlternativeTypes<U, TPartial> : never)
	| TNull;

export declare interface Document {
	[key: string]: any
}

export declare type FilterOperations<T> = T extends Record<string, any> ? {
	[key in keyof T]?: FilterOperators<T[key]>;
} : FilterOperators<T>;

/** The operators of a field holding `TValue`; `TNull` is the `null` `$eq`, `$ne`, `$in` and `$nin` take (see `Condition`). */
export declare interface FilterOperators<TValue, TNull = MissingAsNull<TValue>> {
	/** Every value, or every `$elemMatch` condition (all items one or the other), matches an element. */
	$all?: TValue extends ReadonlyArray<infer U> ? ReadonlyArray<U> | ReadonlyArray<{ $elemMatch: Filter<U> }> : never,
	$bitsAllClear?: LeafOperand<TValue, IntegerType, BitwiseFilter>,
	$bitsAllSet?: LeafOperand<TValue, IntegerType, BitwiseFilter>,
	$bitsAnyClear?: LeafOperand<TValue, IntegerType, BitwiseFilter>,
	$bitsAnySet?: LeafOperand<TValue, IntegerType, BitwiseFilter>,
	$elemMatch?: TValue extends ReadonlyArray<infer U> ? Filter<U> : never,
	$eq?: (NonNullable<TValue> extends ReadonlyArray<infer U> ? TValue | U : TValue) | TNull,
	/**
	 * When `true`, `$exists` matches the documents that contain the field,
	 * including documents where the field value is null.
	 */
	$exists?: boolean,
	$geoIntersects?: TValue extends GeoJson ? { $geometry: GeoJson } : never,
	$geoWithin?: TValue extends GeoJsonMultiPolygon | GeoJsonPolygon ? { $geometry: GeoJsonMultiPolygon | GeoJsonPolygon } : TValue extends [number, number] ? { $box: [[number, number], [number, number]] } | { $center: [[number, number], number] } | { $centerSphere: [[number, number], number] } | { $polygon: [number, number][] } : never,
	$gt?: NonNullable<TValue> extends ReadonlyArray<infer U> ? U : TValue,
	$gte?: NonNullable<TValue> extends ReadonlyArray<infer U> ? U : TValue,
	$in?: NonNullable<TValue> extends ReadonlyArray<infer U> ? ReadonlyArray<Pattern<U> | TNull | U> | ReadonlyArray<TNull | TValue> : ReadonlyArray<Pattern<TValue> | TNull | TValue>,
	$lt?: NonNullable<TValue> extends ReadonlyArray<infer U> ? U : TValue,
	$lte?: NonNullable<TValue> extends ReadonlyArray<infer U> ? U : TValue,
	$maxDistance?: TValue extends [number, number] | GeoJsonPoint ? number : never,
	$minDistance?: TValue extends [number, number] | GeoJsonPoint ? number : never,
	$mod?: LeafOperand<TValue, number, [number, number]>,
	/** Unlike `$eq`'s shorthand, `$ne` takes no regular expression: Mongo refuses one. */
	$ne?: (NonNullable<TValue> extends ReadonlyArray<infer U> ? TValue | U : TValue) | TNull,
	$near?: TValue extends [number, number] | GeoJsonPoint ? [number, number] | NearFilter : never,
	$nearSphere?: TValue extends GeoJsonPoint ? NearFilter : never,
	$nin?: NonNullable<TValue> extends ReadonlyArray<infer U> ? ReadonlyArray<Pattern<U> | TNull | U> | ReadonlyArray<TNull | TValue> : ReadonlyArray<Pattern<TValue> | TNull | TValue>,
	$not?: FilterOperators<TValue, TNull> | LeafOperand<TValue, string, RegExp>,
	$options?: LeafOperand<TValue, string, string>,
	$regex?: LeafOperand<TValue, string, RegExp | string>,
	$size?: TValue extends ReadonlyArray<any> ? number : never,
	$type?: BsonTypeNumeric | MaybeReadonlyArray<BsonTypeNumeric | QueryBsonType> | QueryBsonType
}

export declare interface NearFilter {
	$geometry: GeoJsonPoint,
	$maxDistance?: number,
	$minDistance?: number
}

export declare interface ObjFilterOperators<TSchema extends object> {
	$and?: ObjFilter<TSchema>[],
	$comment?: Document | string,
	/**
	 * An aggregation expression, the same for every schema. A field reference in it takes any name
	 * (`FieldRef` ends in a `$${string}` catch-all, for `$$ROOT.x`, `$$this` and the like), so
	 * `Expr<TSchema>` would accept no more and no less; it would only build the ~170 operator types again
	 * for each schema a filter is written for, which was the largest share of a filter's type-check cost.
	 * What that bought was the editor suggesting the schema's paths inside `$expr`.
	 */
	$expr?: Expr<object>,
	$jsonSchema?: JsonSchema,
	$nor?: ObjFilter<TSchema>[],
	$or?: ObjFilter<TSchema>[],
	$text?: {
		$caseSensitive?: boolean,
		$diacriticSensitive?: boolean,
		$language?: string,
		$search: string
	},
	$where?: ((this: TSchema) => boolean) | string
}

export type Filter<TSchema> = TSchema extends object ? ObjFilter<TSchema> : Condition<TSchema>;

/**
 * `TOperand` where the field, or an element of it when it is an array, is a `TMatch`: Mongo's leaf
 * operators match an array by any element. Distributes over the field's type, so `undefined` drops out.
 */
type LeafOperand<T, TMatch, TOperand> = T extends ReadonlyArray<infer U>
	? U extends TMatch ? TOperand : never
	: T extends TMatch ? TOperand : never;

/**
 * Whether a row may hold no value at `TPath`, so a filter there takes `null`, as Mongo matches a missing field by it: a
 * key on the way, the last included, that is optional or nullable (`a?: { b }` leaves `a.b` missing where `a` is), a
 * key of a record or index signature, a key some member of a union lacks, or an array position, which may lie past
 * the end. A tuple of fixed length has each of its positions; one with an optional or rest part may not. Any other key
 * of an array is read in each element, as a query reads it. A path reached by none of these, through required keys
 * alone, can't be missing.
 *
 * `DotNotation` names an array's positions `${number}`, and a key declared beside a string index signature by the
 * signature's `${string}` (TypeScript folds the literal into it), so neither is told apart further: any position of a
 * tuple with an optional part takes `null`, and so does a key declared beside an index signature.
 */
type MayBeMissing<T, TPath extends string, TDepth extends number[] = []> =
	TDepth['length'] extends 9
		? false
		: T extends readonly (infer U)[]
			? TPath extends `${number}.${string}` | `${number}`
				// A position: past the end of an array, or of a tuple's optional or rest part; a fixed tuple's is there.
				? number extends T['length'] ? true : PresentKeyMissing<T, number & keyof T, TPath, TDepth>
				: MayBeMissing<U, TPath, [...TDepth, 1]>
			: T extends unknown
				? (TPath extends `${infer Key}.${string}` ? Key : TPath) extends infer Key
					? Key extends keyof T
						// Any key of a record or index signature may be missing.
						? string extends keyof T ? true : PresentKeyMissing<T, Key, TPath, TDepth>
						// A key some member of a union lacks.
						: true
					: never
				: never;

/**
 * `null` where a value of type `T` may be missing (`T` holds `undefined`): Mongo matches a missing field by `null`, in
 * the shorthand, `$eq`, `$ne`, `$in` and `$nin`. A field that can't be missing takes no `null` it doesn't declare.
 */
type MissingAsNull<T> = undefined extends T ? null : never;

export type ObjFilter<TSchema extends object> =
	ObjFilterOperators<TSchema> & {
		[P in DotNotation<TSchema>]?: Condition<DotPathValue<TSchema, P>, true, MayBeMissing<TSchema, P> extends false ? never : null>
	};

/** `RegExp` where `T` is a string, for the operators that take a regular expression in place of a value. */
type Pattern<T> = T extends string ? RegExp : never;

/** {@link MayBeMissing} past `TKey`, a key `T` declares: optional or nullable, or what lies below it may be missing. */
type PresentKeyMissing<T, TKey extends keyof T, TPath extends string, TDepth extends number[]> =
	undefined extends T[TKey]
		? true
		: null extends T[TKey]
			? true
			: TPath extends `${string}.${infer Rest}` ? MayBeMissing<NonNullable<T[TKey]>, Rest, [...TDepth, 1]> : false;
