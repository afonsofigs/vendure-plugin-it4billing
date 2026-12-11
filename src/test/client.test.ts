import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import {
	It4BillingClient,
	LoginFailedError,
	ReadOnlyViolationError,
	SessionExpiredError,
	TransportError,
	UnexpectedPageError,
	type It4BillingClientOptions
} from '../client';
import type { HttpSession, RequestLog } from '../client/http';
import { nifCheckDigit } from '../nif';
import type { ArticleSpec, BillingDetails } from '../types';
import { FAKE_ACCOUNT, FakeIt4Billing } from './fake-it4billing';

const fake = new FakeIt4Billing();
const nif = (firstEight: string) => `${firstEight}${nifCheckDigit(firstEight)}`;

const customer: BillingDetails = {
	nif: nif('51234567'),
	name: 'Example Trading, Lda',
	streetLine: 'Rua de Exemplo, 1',
	postalCode: '1000-001',
	city: 'Lisboa',
	countryCode: 'PT'
};

const box: ArticleSpec = {
	reference: 'BOX-M-2610',
	name: 'Monthly box, October 2026',
	productType: 'product',
	unit: 'Un',
	taxType: 'intermediate',
	netUnitPrice: 7876
};

const accessory: ArticleSpec = {
	reference: 'ACC-1',
	name: 'Accessory',
	productType: 'product',
	unit: 'Un',
	taxType: 'normal',
	netUnitPrice: 500
};

function makeClient(overrides: Partial<It4BillingClientOptions> = {}) {
	const logs: RequestLog[] = [];
	const waits: number[] = [];
	const client = new It4BillingClient({
		baseUrl: fake.baseUrl,
		accountId: FAKE_ACCOUNT,
		credentials: { username: fake.username, password: fake.password },
		minRequestIntervalMs: 500,
		requestTimeoutMs: 5000,
		taxTypeIds: { normal: 1, reduced: 2, intermediate: 3, exempt: 4 },
		onRequest: (log) => logs.push(log),
		sleep: async (ms) => {
			waits.push(ms);
		},
		...overrides
	});
	return { client, logs, waits };
}

beforeAll(() => fake.start());
afterAll(() => fake.stop());
afterEach(() => {
	fake.password = 'not-a-real-password';
});

describe('It4BillingClient against the fake IT4Billing', () => {
	test('logs in and out, at the pace of a person', async () => {
		const { client, waits } = makeClient();
		await client.login();
		await client.logout();
		expect(fake.requests.at(-1)).toMatchObject({ method: 'GET', path: 'Login' });
		expect(waits.length).toBeGreaterThan(0);
		expect(waits.every((ms) => ms <= 500)).toBe(true);
	});

	test('names itself in the User-Agent, which IT4Billing needs to serve full pages', async () => {
		const { client } = makeClient();
		await client.login();
		expect(fake.lastUserAgent).toMatch(
			/^Mozilla\/5\.0 \(compatible; vendure-plugin-it4billing\/\d+\.\d+\.\d+\)$/
		);
		await client.logout();
		const { client: plain } = makeClient({ userAgent: 'node' });
		await expect(plain.login()).rejects.toThrow(/no ScriptManager/);
	});

	test('a refused login throws once and is never retried', async () => {
		const { client } = makeClient();
		fake.password = 'changed';
		const before = fake.logins;
		await expect(client.login()).rejects.toBeInstanceOf(LoginFailedError);
		expect(fake.logins - before).toBe(1);
	});

	test('creates and finds a customer by NIF', async () => {
		const { client } = makeClient();
		await client.login();
		expect(await client.findClientByNif(customer.nif)).toBeUndefined();
		const created = await client.createClient(customer);
		expect(created).toMatchObject({ nif: customer.nif, name: customer.name });
		expect(created.suggestion).toBe(
			`${created.id} | ${customer.name} | ${customer.name} | ${customer.nif}`
		);
		expect(fake.clients.at(-1)).toMatchObject({
			address: customer.streetLine,
			country: 'Portugal'
		});
		await client.logout();
	});

	test('reads and updates an existing customer, never its NIF', async () => {
		const { client } = makeClient();
		await client.login();
		const found = (await client.findClientByNif(customer.nif))!;
		expect(await client.getClient(found)).toEqual({
			fiscalName: customer.name,
			name: customer.name,
			streetLine: customer.streetLine,
			postalCode: customer.postalCode,
			city: customer.city,
			country: 'Portugal'
		});
		const moved = {
			...customer,
			streetLine: 'Avenida Nova, 2',
			postalCode: '4000-001',
			city: 'Porto'
		};
		await client.updateClient(found, moved);
		expect(await client.getClient(found)).toMatchObject({
			streetLine: 'Avenida Nova, 2',
			city: 'Porto'
		});
		expect(fake.clients.filter((c) => c.nif === customer.nif)).toHaveLength(1);
		await client.updateClient(found, customer);
		await client.logout();
	});

	test('a customer form opens only with "edit" on the list, never by its URL alone', async () => {
		const { client } = makeClient({ readOnly: true });
		await client.login();
		const found = (await client.findClientByNif(customer.nif))!;
		const http = (client as unknown as { http: HttpSession }).http;
		await http.get('Clients/List');
		await expect(http.get(`Client?Id=${found.id}`)).rejects.toMatchObject({ status: 500 });
		expect(await client.getClient(found)).toMatchObject({ name: customer.name });
		await client.logout();
	});

	test('the fake writes postback links as IT4Billing does, with the quotes as entities', async () => {
		const { client } = makeClient({ readOnly: true });
		await client.login();
		const found = (await client.findClientByNif(customer.nif))!;
		const http = (client as unknown as { http: HttpSession }).http;
		const list = (await http.get('Clients/List')).text();
		expect(list).toContain(
			'href="javascript:__doPostBack(&#39;ctl00$Content$GridView1$ctl02$UpdateBtn&#39;,&#39;&#39;)"'
		);
		expect(list).not.toContain("__doPostBack('");
		expect(await client.getClient(found)).toMatchObject({ name: customer.name });
		expect(fake.lastClientRows).toEqual([found.id]);
		await client.logout();
	});

	test('opens the form of the customer with that id when several share its NIF', async () => {
		const shared = nif('52345678');
		const twin = (id: string, name: string) =>
			fake.clients.push({
				id,
				name,
				fiscalName: name,
				nif: shared,
				address: `Rua ${name}, 1`,
				postalCode: '1000-001',
				city: 'Lisboa',
				country: 'Portugal'
			});
		twin('40', 'First Twin, Lda');
		twin('41', 'Second Twin, Lda');
		const { client } = makeClient({ readOnly: true });
		await client.login();
		expect(await client.getClient({ id: '41', nif: shared })).toMatchObject({
			name: 'Second Twin, Lda'
		});
		expect(fake.lastClientRows).toEqual(['40', '41']);
		expect(await client.getClient({ id: '40', nif: shared })).toMatchObject({
			name: 'First Twin, Lda'
		});
		await expect(client.getClient({ id: '42', nif: shared })).rejects.toThrow(
			'Customer 42 is not in the customer list searched by its NIF'
		);
		await client.logout();
	});

	describe('"edit" on a customer row', () => {
		const first = nif('53456789');
		const second = nif('54567890');
		const person = (id: string, taxNumber: string, name: string) => ({
			id,
			name,
			fiscalName: name,
			nif: taxNumber,
			address: `Rua ${name}, 1`,
			postalCode: '1000-001',
			city: 'Lisboa',
			country: 'Portugal'
		});
		const saves = () => fake.requests.filter((r) => r.control === 'ctl00$Content$SaveClient');

		afterEach(() => {
			fake.editOpens = undefined;
			fake.hideEditLinks = false;
		});

		test('an "edit" that opens another customer fails, and nothing is saved', async () => {
			fake.clients.push(person('60', first, 'Row Owner, Lda'), person('61', second, 'Other, Lda'));
			const { client } = makeClient();
			await client.login();
			fake.editOpens = '61';
			const updates = fake.clientUpdates;
			const savesBefore = saves().length;
			await expect(
				client.updateClient({ id: '60', nif: first }, { ...customer, nif: first })
			).rejects.toThrow('"Edit" on customer 60 opened an unexpected page');
			await expect(client.getClient({ id: '60', nif: first })).rejects.toBeInstanceOf(
				UnexpectedPageError
			);
			expect(fake.clientUpdates).toBe(updates);
			expect(saves()).toHaveLength(savesBefore);
			expect(fake.clients.find((c) => c.id === '61')!.name).toBe('Other, Lda');
			await client.logout();
		});

		test('a row without its "edit" link is not clicked', async () => {
			fake.clients.push(person('62', nif('55678901'), 'No Link, Lda'));
			const { client } = makeClient();
			await client.login();
			fake.hideEditLinks = true;
			const requests = fake.requests.length;
			await expect(client.getClient({ id: '62', nif: nif('55678901') })).rejects.toBeInstanceOf(
				UnexpectedPageError
			);
			expect(fake.requests.slice(requests).filter((r) => r.control?.endsWith('UpdateBtn'))).toEqual(
				[]
			);
			await client.logout();
		});
	});

	test('the fake treats a search button in the body as a search, even with an "edit" event target', async () => {
		const searched = nif('56789012');
		fake.clients.push({
			id: '63',
			name: 'Searched, Lda',
			fiscalName: 'Searched, Lda',
			nif: searched,
			address: 'Rua Searched, 1',
			postalCode: '1000-001',
			city: 'Lisboa',
			country: 'Portugal'
		});
		const { client } = makeClient({ readOnly: true });
		await client.login();
		const http = (client as unknown as { http: HttpSession }).http;
		const list = await http.get('Clients/List');
		const viewState = /name="__VIEWSTATE"[^>]*value="([^"]*)"/.exec(list.text())![1];
		const res = await http.post('Clients/List', [
			['__EVENTTARGET', 'ctl00$Content$GridView1$ctl02$UpdateBtn'],
			['__EVENTARGUMENT', ''],
			['__VIEWSTATE', viewState],
			['ctl00$Content$tsearch', searched],
			['ctl00$Content$bsearch', 'Pesquisar']
		]);
		expect(res.url).toContain('Clients/List');
		expect(res.text()).toContain('value="63"');
		expect(res.text()).not.toContain('Client?Id=');
	});

	test('creates articles with their tax type and net price', async () => {
		const { client } = makeClient();
		await client.login();
		const created = await client.createArticle(box);
		await client.createArticle(accessory);
		expect(created).toEqual({
			reference: box.reference,
			name: box.name,
			suggestion: `${box.reference} | ${box.name}`
		});
		expect(fake.articles.find((a) => a.reference === box.reference)).toMatchObject({
			taxId: '3',
			priceMilli: 78760,
			productType: '1'
		});
		await client.logout();
	});

	test('builds a two-rate invoice-receipt and only issues it on save', async () => {
		const { client } = makeClient();
		await client.login();
		const target = (await client.findClientByNif(customer.nif))!;
		const savesBefore = fake.saves;
		const totals = await client.buildDocument({
			documentType: 'Fatura-Recibo',
			client: target,
			lines: [
				{ article: box, quantity: 1, discountPercent: 20 },
				{ article: accessory, quantity: 2, discountPercent: 0, description: 'Accessory, black' }
			],
			paymentMethod: 'Card',
			comments: 'Order ABC123',
			referenceDate: new Date(2026, 8, 11)
		});
		// 78,76 with 20% is 63,008, rounded to 63,01; VAT 13% is 8,19. Plus 2 x 5,00 at 23%.
		expect(totals).toEqual({
			gross: 8876,
			discount: 1575,
			net: 7301,
			retention: 0,
			vat: 1049,
			total: 8350
		});
		expect(fake.saves).toBe(savesBefore);

		const number = await client.saveDocument();
		expect(number).toMatch(/^FR FR\/\d+$/);
		expect(fake.saves).toBe(savesBefore + 1);
		expect(fake.documents.at(-1)).toMatchObject({
			number,
			comments: 'Order ABC123',
			payment: 'Card',
			referralDate: '11-09-2026',
			total: 8350
		});
		expect(fake.documents.at(-1)!.lines[1].description).toBe('Accessory, black');

		const printsBefore = fake.prints;
		expect((await client.printDocument()).equals(fake.pdf)).toBe(true);
		expect(fake.prints).toBe(printsBefore + 1);
		await client.logout();
	});

	test('a read-only client builds documents but refuses every write', async () => {
		const { client } = makeClient({ readOnly: true });
		await client.login();
		const target = (await client.findClientByNif(customer.nif))!;
		const savesBefore = fake.saves;
		await client.buildDocument({
			documentType: 'Fatura-Recibo',
			client: target,
			lines: [{ article: box, quantity: 1, discountPercent: 20 }],
			paymentMethod: 'Card',
			comments: 'Order DRY'
		});
		await expect(client.saveDocument()).rejects.toBeInstanceOf(ReadOnlyViolationError);
		await expect(client.createClient(customer)).rejects.toBeInstanceOf(ReadOnlyViolationError);
		await expect(client.createArticle(box)).rejects.toBeInstanceOf(ReadOnlyViolationError);
		await expect(client.updateClient(target, customer)).rejects.toBeInstanceOf(
			ReadOnlyViolationError
		);
		await expect(client.printDocument()).rejects.toBeInstanceOf(ReadOnlyViolationError);
		expect(fake.saves).toBe(savesBefore);
		await client.logout();
	});

	test('refuses an unknown article and values longer than the field allows', async () => {
		const { client } = makeClient({ readOnly: true });
		await client.login();
		const target = (await client.findClientByNif(customer.nif))!;
		const base = { documentType: 'Fatura-Recibo', client: target, paymentMethod: 'Card' };
		await expect(
			client.buildDocument({
				...base,
				lines: [{ article: { ...box, reference: 'MISSING' }, quantity: 1, discountPercent: 0 }],
				comments: 'x'
			})
		).rejects.toThrow(/MISSING does not exist/);
		await expect(
			client.buildDocument({
				...base,
				lines: [{ article: box, quantity: 1, discountPercent: 0 }],
				comments: 'x'.repeat(51)
			})
		).rejects.toThrow(/at most 50/);
		await client.logout();
	});

	test('notices an expired session instead of acting on the wrong page', async () => {
		const { client } = makeClient({ readOnly: true });
		await client.login();
		fake.expireSessions();
		await expect(client.buildDocument({} as never)).rejects.toBeInstanceOf(SessionExpiredError);
	});

	test('surfaces HTTP failures as transport errors', async () => {
		const { client } = makeClient({ readOnly: true });
		await client.login();
		fake.failOnce({ match: 'Search_Clients.ashx', status: 503 });
		await expect(client.findClientByNif(customer.nif)).rejects.toBeInstanceOf(TransportError);
		await client.logout();
	});

	test('logs requests without bodies, search terms or credentials', async () => {
		const { client, logs } = makeClient({ readOnly: true });
		await client.login();
		await client.findClientByNif(customer.nif);
		await client.logout();
		const text = JSON.stringify(logs);
		expect(text).not.toContain(fake.password);
		expect(text).not.toContain(fake.username);
		expect(text).not.toContain(customer.nif);
		expect(logs.find((l) => l.path === 'Search_Clients.ashx')).toBeDefined();
	});
});
