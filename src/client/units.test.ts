import { describe, expect, test } from 'vitest';
import { isDelta, parseDelta } from './delta';
import { UnexpectedPageError } from './errors';
import { WebForm } from './form';
import { formatCents, formatDate, formatDecimal, parseAmount } from './money';

describe('money', () => {
	test.each([
		['78,76 €', 7876],
		['1.234,56 €', 123456],
		['0,00', 0],
		['13,00%', 1300],
		['30,885 €', 3089],
		['30,884', 3088],
		['-15,75 €', -1575]
	])('parses %s', (text, cents) => {
		expect(parseAmount(text)).toBe(cents);
	});

	test('an empty amount is undefined, garbage throws', () => {
		expect(parseAmount(' € ')).toBeUndefined();
		expect(() => parseAmount('abc')).toThrow();
	});

	test('formats cents, decimals and dates the IT4Billing way', () => {
		expect(formatCents(7876)).toBe('78,76');
		expect(formatCents(5)).toBe('0,05');
		expect(() => formatCents(1.5)).toThrow();
		expect(formatDecimal(20)).toBe('20,00');
		expect(formatDecimal(1)).toBe('1,00');
		expect(formatDate(new Date(2026, 8, 11))).toBe('11-09-2026');
	});
});

describe('delta', () => {
	test('parses records, including content with pipes and accents', () => {
		const record = (type: string, id: string, c: string) => `${c.length}|${type}|${id}|${c}|`;
		const content = 'a|b é';
		const body =
			record('updatePanel', 'P1', content) +
			record('hiddenField', '__VIEWSTATE', 'xyz') +
			record('pageRedirect', '', encodeURIComponent('/acc/Client?x=1'));
		expect(isDelta(body)).toBe(true);
		const delta = parseDelta(body);
		expect(delta.updatePanels.get('P1')).toBe(content);
		expect(delta.hiddenFields.get('__VIEWSTATE')).toBe('xyz');
		expect(delta.redirect).toBe('/acc/Client?x=1');
	});

	test('rejects a truncated response', () => {
		expect(() => parseDelta('10|updatePanel|P1|short|')).toThrow(/Malformed/);
	});

	test('an HTML page is not a delta', () => {
		expect(isDelta('<!DOCTYPE html>')).toBe(false);
	});
});

describe('WebForm', () => {
	const html = `<html><body><form>
		<input type="hidden" name="__VIEWSTATE" value="v1" />
		<input name="A" value="Intermédia &amp; Co" />
		<input name="B" value="x" disabled="disabled" />
		<input type="checkbox" name="C" checked="checked" />
		<input type="checkbox" name="D" />
		<input type="submit" name="E" value="" />
		<input type="file" name="F" />
		<select name="S"><option value="1">Um</option><option value="2" selected="selected">Dois</option></select>
		<textarea name="T">texto</textarea>
		<div id="P"><input name="row$ctl03$ArticleNew" value="" /></div>
		<a href="javascript:__doPostBack(&#39;row$ctl02$UpdateBtn&#39;,&#39;&#39;)"></a>
		<a href="javascript:__doPostBack('row$ctl05$UpdateBtn','')"></a>
		<script>Sys.WebForms.PageRequestManager._initialize('ctl00$ScriptManager', 'form2', [], [], [], 90, '');</script>
	</form></body></html>`;

	test('submits what a browser would', () => {
		const f = new WebForm(html);
		expect(f.fields()).toEqual([
			['__VIEWSTATE', 'v1'],
			['A', 'Intermédia & Co'],
			['C', 'on'],
			['S', '2'],
			['T', 'texto'],
			['row$ctl03$ArticleNew', '']
		]);
	});

	test('sets values and selects by text', () => {
		const f = new WebForm(html);
		f.set('A', 'novo "valor"');
		expect(f.selectByText('S', 'Um')).toBe('1');
		expect(f.value('A')).toBe('novo "valor"');
		expect(f.value('S')).toBe('1');
		expect(() => f.selectByText('S', 'Três')).toThrow();
	});

	test('submits values with entities or markup in them exactly as they were set', () => {
		const f = new WebForm(html);
		const tricky = 'AT&amp;T, Smith &copy Lda, <b>x</b> & "y"';
		f.set('A', tricky);
		f.set('T', tricky);
		expect(f.value('A')).toBe(tricky);
		expect(f.value('T')).toBe(tricky);
		expect(f.fields()).toEqual(
			expect.arrayContaining([
				['A', tricky],
				['T', tricky]
			])
		);
	});

	test('finds postback links with the quotes as entities, as IT4Billing writes them, or plain', () => {
		const f = new WebForm(html);
		expect(f.hasPostBackLink('row$ctl02$UpdateBtn')).toBe(true);
		expect(f.hasPostBackLink('row$ctl05$UpdateBtn')).toBe(true);
		expect(f.hasPostBackLink('row$ctl02$Update')).toBe(false);
		expect(f.hasPostBackLink('row$ctl03$UpdateBtn')).toBe(false);
	});

	test('applies a delta to a panel and to hidden fields', () => {
		const f = new WebForm(html);
		f.applyDelta(
			parseDelta(
				`${'<input name="row$ctl04$ArticleNew" value="" />'.length}|updatePanel|P|<input name="row$ctl04$ArticleNew" value="" />|8|hiddenField|__VIEWSTATE|v&amp;2<|8|hiddenField|__EXTRA|a&amp;b<|`
			)
		);
		expect(f.findName('$ArticleNew')).toBe('row$ctl04$ArticleNew');
		expect(f.value('__VIEWSTATE')).toBe('v&amp;2<');
		expect(f.value('__EXTRA')).toBe('a&amp;b<');
	});

	test('nests badly closed markup as a browser does, in the page and in a panel', () => {
		const panel = '<div><section><div><input name="N" value="a&nbsp;b" /></section></div>';
		const f = new WebForm(
			`<form><div id="P1">${panel}</div><div id="P2"><input name="M" value="1" /></div></form>`
		);
		const both = `${panel.length}|updatePanel|P1|${panel}|${'<i></i>'.length}|updatePanel|P2|<i></i>|`;
		f.applyDelta(parseDelta(both));
		expect(f.fields()).toEqual([['N', 'a b']]);
	});

	test('refuses a page with a named field outside the form: a stray </div> inside it', () => {
		const f = new WebForm(
			'<div><form><input name="__VIEWSTATE" value="v" /></div><input name="__EVENTVALIDATION" value="e" /></form></div>'
		);
		expect(() => f.fields()).toThrow(UnexpectedPageError);
		expect(() => f.fields()).toThrow(/__EVENTVALIDATION/);
	});

	test('refuses a page with a named field outside the form: a form opened inside a table', () => {
		const f = new WebForm(
			'<table><form><input type="hidden" name="__VIEWSTATE" value="v" /></form></table>'
		);
		expect(() => f.fields()).toThrow(UnexpectedPageError);
		expect(() => f.fields()).toThrow(/__VIEWSTATE/);
	});

	test('reads the ScriptManager id', () => {
		expect(new WebForm(html).scriptManagerId()).toBe('ctl00$ScriptManager');
	});
});
