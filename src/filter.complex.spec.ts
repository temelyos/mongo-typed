/* eslint-disable @typescript-eslint/no-unused-vars */
/**
 * Complex real-world schema coverage for `Filter` / `ObjFilter`.
 *
 * This spec is also the regression guard for type-checker performance. It
 * builds a large customer account schema — many scalar fields,
 * arrays-of-objects, deep nesting, a recursive `roles` field, a three-way
 * discriminated union (`LinkedAccount`), and `Record<string, ...>` localized
 * fields. That shape is what drives `ObjFilter<CustomerAccount>` instantiation cost,
 * so exercising it in the normal `npm test` run means a refactor of `Filter`
 * that breaks behavior — or reintroduces the instantiation blow-up badly enough
 * to error — fails right here instead of silently.
 *
 * The schema is declared inline (not imported) so it is scoped to this spec and
 * never shipped in `dist`.
 *
 * To measure instantiations ad hoc (there is no dedicated perf config anymore),
 * type-check the whole project — including the spec files — and watch the
 * `Instantiations` line:
 *   npx tsc --noEmit --extendedDiagnostics
 * That uses the root `tsconfig.json`, which includes the specs. Note
 * `tsconfig.build.json` excludes `*.spec.ts`, so `-p tsconfig.build.json` would
 * NOT exercise this scenario.
 */
import { describe, it } from 'node:test';

import type { Assert, Includes } from './types.js';

import { Filter, ObjFilter } from './filter.js';
import { Identifiable } from './identifiable.js';

interface AccessLevel extends Auditable {
	_id: string,
	description?: LocalizedStringInput,
	isSystem: boolean,
	name: string,
	position: number,
	store?: BasicStore,
	tags?: LocalizedStringArrayInput
}
interface Address {
	country?: string,
	district?: string,
	label?: string,
	locality?: string,
	postalCode?: string,
	street?: string[],
	subdistrict?: string,
	sublocality?: string
}

interface Auditable {
	createdAt: Date,
	createdBy: BasicUser,
	updatedAt: Date,
	updatedBy: BasicUser
}

interface BasicStore extends Auditable {
	_id: string,
	aliases?: string[],
	deletedAt?: Date,
	deletedBy?: BasicUser,
	encryption: StoreEncryption,
	name: string,
	settings?: StoreSettings,
	slug?: string
}

interface BasicUser {
	_id: string,
	name?: PersonName,
	profilePicture?: string,
	username: string
}

interface ContactMethod {
	country?: string,
	id: string,
	label?: string,
	type?: string,
	value?: string,
	verifiedAt?: Date
}

interface CustomerAccount extends Auditable {
	_id: string,
	accessLevels?: AccessLevel[],
	authorizations?: LinkedAccount[],
	authorizationToken?: string,
	authorizationTokenExpiration?: Date,
	contactMethods?: ContactMethod[],
	country: string,
	deletedAt?: Date,
	deletedBy?: BasicUser,
	isGlobal?: boolean,
	isSuperAdmin?: boolean,
	languageCode: string,
	lastLoginDate?: Date,
	locations?: Address[],
	mustChangePassword?: boolean,
	name?: PersonNameInput,
	permissions?: string,
	profilePicture?: string,
	removeAuthorizations?: LinkedAccount[],
	roles?: Role[],
	stores?: string[],
	twoFactor?: UserTwoFactor,
	type: 'User',
	username: string
}

interface EncryptedField {
	authTag: string,
	ciphertext: string,
	iv: string,
	keyVersion: number
}

type LinkedAccount = LinkedAccountByName | LinkedAccountWithHash | LinkedAccountWithPasskey;

interface LinkedAccountByName {
	accountName?: string,
	lastUsedAt?: Date,
	service: string,
	sub: string
}

interface LinkedAccountWithHash {
	hash: string,
	lastUsedAt?: Date,
	passwordSetAt?: Date,
	previousHashes?: string[],
	service: string
}

interface LinkedAccountWithPasskey {
	backedUp?: boolean,
	deviceType: 'multiDevice' | 'singleDevice',
	keyId: string,
	label?: string,
	lastUsedAt?: Date,
	publicKey: string,
	service: 'passkey',
	signCount: number,
	transports?: ('ble' | 'hybrid' | 'internal' | 'nfc' | 'usb')[],
	verifiedAt: Date
}

type LocalizedStringArrayInput = Record<string, string[]> | string[];

type LocalizedStringInput = Record<string, string> | string;

interface PersonName {
	first?: string,
	last?: string,
	middle?: string,
	prefix?: string,
	suffix?: string
}

type PersonNameInput = PersonName;

interface Role extends Auditable {
	_id: string,
	accessLevels?: AccessLevel[],
	description?: LocalizedStringInput,
	isSystem?: boolean,
	name: LocalizedStringInput,
	roles?: Role[],
	store?: BasicStore,
	tags?: LocalizedStringArrayInput
}

interface StoreEncryption {
	activeVersion: number,
	keys: { createdAt: Date, version: number, wrappedDek: string }[]
}

interface StoreSettings {
	defaultLanguage?: string,
	theme?: string
}

interface TwoFactorEnrollment {
	backedUp?: boolean,
	contactMethodId?: string,
	deviceType?: 'multiDevice' | 'singleDevice',
	keyId?: string,
	label?: string,
	lastUsedAt?: Date,
	method: string,
	publicKey?: string,
	secret?: EncryptedField,
	signCount?: number,
	transports?: ('ble' | 'hybrid' | 'internal' | 'nfc' | 'usb')[],
	verifiedAt: Date
}

interface UserTwoFactor {
	backupCodes?: { generatedAt: Date, hashes: string[] },
	enrollments?: TwoFactorEnrollment[],
	gracePeriodEndsAt?: Date
}

describe('Filter — complex CustomerAccount schema', () => {
	it('accepts a representative where clause (dot-notation, operators, $or)', () => {
		const where: ObjFilter<CustomerAccount> = {
			'$or': [
				{ isSuperAdmin: true },
				{ 'twoFactor.gracePeriodEndsAt': { $exists: true } }
			],
			'name.first': { $regex: /^a/ },
			'roles': { $elemMatch: { isSystem: true } },
			'roles.name': 'administrator',
			'stores': { $in: ['64b2f0a1c3d4e5f6a7b8c9d0'] },
			'username': { $in: ['alice', 'bob'] }
		};

		void where;
	});

	it('round-trips through a generic clone helper', () => {
		function clone<T>(value: T): T {
			return value;
		}

		const where: ObjFilter<CustomerAccount> = { username: { $in: ['alice', 'bob'] } };
		const cloned: ObjFilter<CustomerAccount> = clone(where);

		void cloned;
	});

	it('accepts a generic data-store find({ where }) call-site', async () => {
		async function find<T extends Identifiable>(options: { where?: ObjFilter<T> }): Promise<T[]> {
			return [];
		}

		await find<CustomerAccount>({
			where: {
				'_id': { $in: ['64b2f0a1c3d4e5f6a7b8c9d0'] },
				'authorizations': { $elemMatch: { service: 'passkey' } },
				'country': 'US',
				'deletedBy._id': { $exists: false },
				'mustChangePassword': true
			}
		});
	});

	it('supports nested $and / $or / $nor recursion', () => {
		const where: ObjFilter<CustomerAccount> = {
			$and: [
				{ $or: [{ isGlobal: true }, { 'name.last': 'smith' }] },
				{ $nor: [{ isSuperAdmin: true }, { 'twoFactor.enrollments.method': 'totp' }] }
			]
		};

		void where;
	});

	it('Filter<CustomerAccount> top-level entry point parity', () => {
		const where: Filter<CustomerAccount> = {
			'accessLevels.position': { $gte: 0 },
			'contactMethods.value': { $regex: /@/ },
			'locations.country': 'US'
		};

		void where;
	});

	it('pins Filter<CustomerAccount> value shapes (guards against a perf refactor changing behavior)', () => {
		type Scalar = Assert<Includes<Filter<CustomerAccount>['username'], string>>;
		type Bool = Assert<Includes<Filter<CustomerAccount>['isSuperAdmin'], { $exists: true }>>;
		type DotNested = Assert<Includes<Filter<CustomerAccount>['name.first'], string>>;
		type ArrayElem = Assert<Includes<Filter<CustomerAccount>['roles'], { $elemMatch: Filter<Role> }>>;
		type BooleanRecursion = Assert<Includes<Filter<CustomerAccount>['$and'], Filter<CustomerAccount>[]>>;
	});
});
