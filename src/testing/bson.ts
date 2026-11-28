/**
 * Stand-ins for BSON values, so the arbitraries draw `ObjectId`, `Long`, `Decimal128`, `Binary` and the rest without a
 * `bson` dependency: a class per type carrying `_bsontype` on its prototype, as the BSON classes do, with the text
 * that spells it as its `toString`. A consumer passes real ones through an arbitrary's `values` option.
 */

const classes = new Map<string, new (text: string) => object>();

/** A stand-in BSON value of `type` (`ObjectId`, `Long`, `Int32`, `Double`, `Decimal128`, `Binary`, `Code`, ...) spelled `text`. */
export function bsonStandIn(type: string, text: string): object {
	let standIn = classes.get(type);

	if (!standIn) {
		standIn = class {
			readonly text: string;

			constructor(value: string) {
				this.text = value;
			}

			toJSON(): string {
				return this.text;
			}

			toString(): string {
				return this.text;
			}

			valueOf(): number | string {
				return type === 'ObjectId' || type === 'Binary' || type === 'Code' ? this.text : Number(this.text);
			}
		};
		Object.defineProperty(standIn.prototype, '_bsontype', { value: type });
		classes.set(type, standIn);
	}

	return new standIn(text);
}
