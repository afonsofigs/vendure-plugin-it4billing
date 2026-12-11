import {
	defaultTreeAdapter as tree,
	html as HTML,
	parse,
	parseFragment,
	serialize,
	type DefaultTreeAdapterMap
} from 'parse5';
import type { Delta } from './delta';
import { UnexpectedPageError } from './errors';

type Element = DefaultTreeAdapterMap['element'];
type ParentNode = DefaultTreeAdapterMap['parentNode'];

export interface SelectOption {
	value: string;
	text: string;
}

const CONTROLS = ['input', 'select', 'textarea'];

/**
 * @description
 * A WebForms page held as a DOM: fields keep the values set on them and UpdatePanel deltas replace
 * their panels. The tree is the one a browser builds, from parse5 (the HTML specification parser).
 * `fields()` returns the named fields of the form, without the disabled ones, and refuses the page
 * if a named field sits outside the form. Attribute values and text are held decoded.
 */
export class WebForm {
	private readonly document: DefaultTreeAdapterMap['document'];

	constructor(html: string) {
		this.document = parse(html);
		if (!this.first((el) => el.tagName === 'form')) {
			throw new UnexpectedPageError('The page has no form');
		}
	}

	/** The page as HTML. */
	html(): string {
		return serialize(this.document);
	}

	private first(test: (el: Element) => boolean): Element | undefined {
		return find(this.document, test, true)[0];
	}

	private all(test: (el: Element) => boolean): Element[] {
		return find(this.document, test);
	}

	private element(name: string): Element | undefined {
		return this.first((el) => attr(el, 'name') === name);
	}

	private require(name: string): Element {
		const el = this.element(name);
		if (!el) throw new UnexpectedPageError(`The page has no field ${name}`);
		return el;
	}

	has(name: string): boolean {
		return !!this.element(name);
	}

	/** An attribute of the field named `name`, if both exist. */
	attribute(name: string, attribute: string): string | undefined {
		const el = this.element(name);
		return el && attr(el, attribute);
	}

	/**
	 * Whether a link on the page posts back to `target`. IT4Billing writes the quotes of these links
	 * as `&#39;`, so the check reads the decoded `href`, never the HTML.
	 */
	hasPostBackLink(target: string): boolean {
		const href = `javascript:__doPostBack('${target}',`;
		return this.all((el) => el.tagName === 'a').some((a) =>
			(attr(a, 'href') ?? '').startsWith(href)
		);
	}

	/** The names of the fields whose name ends with `suffix`, in document order. */
	names(suffix: string): string[] {
		return this.all(
			(el) => CONTROLS.includes(el.tagName) && !!attr(el, 'name')?.endsWith(suffix)
		).map((el) => attr(el, 'name')!);
	}

	/** The name of the first field whose name ends with `suffix`, for positional grid fields. */
	findName(suffix: string): string | undefined {
		return this.names(suffix)[0];
	}

	isDisabled(name: string): boolean {
		return attr(this.require(name), 'disabled') !== undefined;
	}

	value(name: string): string {
		const el = this.require(name);
		if (el.tagName === 'select') return this.selected(el)?.value ?? '';
		if (el.tagName === 'textarea') return textContent(el);
		return attr(el, 'value') ?? '';
	}

	options(name: string): SelectOption[] {
		return find(this.require(name), (el) => el.tagName === 'option').map((o) => ({
			value: attr(o, 'value') ?? textContent(o),
			text: textContent(o).trim()
		}));
	}

	set(name: string, value: string): void {
		const el = this.require(name);
		if (el.tagName === 'select') {
			const options = find(el, (o) => o.tagName === 'option');
			const target = options.find((o) => (attr(o, 'value') ?? textContent(o)) === value);
			if (!target) throw new UnexpectedPageError(`Field ${name} has no option ${value}`);
			options.forEach((o) => removeAttr(o, 'selected'));
			setAttr(target, 'selected', 'selected');
		} else if (el.tagName === 'textarea') {
			[...el.childNodes].forEach((n) => tree.detachNode(n));
			tree.insertText(el, value);
		} else {
			setAttr(el, 'value', value);
		}
	}

	/** Selects the option whose visible text is `text`, and returns its value. */
	selectByText(name: string, text: string): string {
		const option = this.options(name).find((o) => o.text === text);
		if (!option) throw new UnexpectedPageError(`Field ${name} has no option "${text}"`);
		this.set(name, option.value);
		return option.value;
	}

	/**
	 * Text content of the element with this id, trimmed; `undefined` if it does not exist. IT4Billing
	 * uses static ids, so the same id can appear on several elements: pass `tag` to pick one.
	 */
	textById(id: string, tag = ''): string | undefined {
		const el = this.first((e) => attr(e, 'id') === id && (!tag || e.tagName === tag));
		return el && textContent(el).trim();
	}

	/** The ScriptManager id declared by the page, needed for partial postbacks. */
	scriptManagerId(): string {
		const match = this.html().match(/PageRequestManager\._initialize\('([^']+)'/);
		if (!match) throw new UnexpectedPageError('The page has no ScriptManager');
		return match[1];
	}

	/** The validation message IT4Billing shows when it refuses an action, if any. */
	validationMessage(): string | undefined {
		const text = this.textById('Content_ValMsg');
		return text ? text : undefined;
	}

	/**
	 * Applies a partial postback response: replaces the updated panels and hidden fields. A panel's
	 * HTML is parsed in the panel's context, as `innerHTML` does in a browser.
	 */
	applyDelta(delta: Delta): void {
		for (const [id, html] of delta.updatePanels) {
			const panel = this.first((el) => attr(el, 'id') === id);
			if (!panel) throw new UnexpectedPageError(`The page has no update panel ${id}`);
			const content = parseFragment(panel, html, {});
			[...panel.childNodes].forEach((n) => tree.detachNode(n));
			[...content.childNodes].forEach((n) => tree.appendChild(panel, n));
		}
		for (const [name, value] of delta.hiddenFields) {
			const el = this.element(name);
			if (el) setAttr(el, 'value', value);
			else {
				const input = tree.createElement('input', HTML.NS.HTML, [
					{ name: 'type', value: 'hidden' },
					{ name: 'name', value: name },
					{ name: 'id', value: name },
					{ name: 'value', value }
				]);
				tree.appendChild(this.first((e) => e.tagName === 'form')!, input);
			}
		}
	}

	/**
	 * The named fields of the form that are not disabled, in document order, without any submit
	 * button. Throws if a named field is outside every form: the parser can leave a field that
	 * belongs to the form out of its subtree, and a POST built from the subtree would miss it.
	 */
	fields(): [string, string][] {
		const out: [string, string][] = [];
		const named = this.all(
			(el) => [...CONTROLS, 'button'].includes(el.tagName) && !!attr(el, 'name')
		);
		const stray = named.find((el) => !inForm(el));
		if (stray) {
			throw new UnexpectedPageError(`The field ${attr(stray, 'name')} is outside the page form`);
		}
		const controls = named.filter((el) => CONTROLS.includes(el.tagName));
		for (const el of controls) {
			const name = attr(el, 'name');
			if (!name || attr(el, 'disabled') !== undefined) continue;
			const type = (attr(el, 'type') ?? 'text').toLowerCase();
			if (el.tagName === 'input') {
				if (['submit', 'button', 'image', 'reset', 'file'].includes(type)) continue;
				if (type === 'checkbox' || type === 'radio') {
					if (attr(el, 'checked') !== undefined) out.push([name, attr(el, 'value') ?? 'on']);
					continue;
				}
				out.push([name, attr(el, 'value') ?? '']);
			} else if (el.tagName === 'select') {
				out.push([name, this.selected(el)?.value ?? '']);
			} else {
				out.push([name, textContent(el)]);
			}
		}
		return out;
	}

	private selected(select: Element): SelectOption | undefined {
		const options = find(select, (o) => o.tagName === 'option');
		const chosen = options.find((o) => attr(o, 'selected') !== undefined) ?? options[0];
		return chosen
			? { value: attr(chosen, 'value') ?? textContent(chosen), text: textContent(chosen).trim() }
			: undefined;
	}
}

/** The elements under `root` that pass `test`, in document order. */
function find(root: ParentNode, test: (el: Element) => boolean, firstOnly = false): Element[] {
	const out: Element[] = [];
	const visit = (node: ParentNode): boolean => {
		for (const child of node.childNodes) {
			if (!tree.isElementNode(child)) continue;
			if (test(child)) {
				out.push(child);
				if (firstOnly) return true;
			}
			if (visit(child)) return true;
		}
		return false;
	};
	visit(root);
	return out;
}

function attr(el: Element, name: string): string | undefined {
	return el.attrs.find((a) => a.name === name)?.value;
}

function setAttr(el: Element, name: string, value: string): void {
	const existing = el.attrs.find((a) => a.name === name);
	if (existing) existing.value = value;
	else el.attrs.push({ name, value });
}

function removeAttr(el: Element, name: string): void {
	el.attrs = el.attrs.filter((a) => a.name !== name);
}

function textContent(node: ParentNode): string {
	return node.childNodes
		.map((n) => (tree.isTextNode(n) ? n.value : 'childNodes' in n ? textContent(n) : ''))
		.join('');
}

function inForm(el: Element): boolean {
	for (let p = el.parentNode; p; p = 'parentNode' in p ? p.parentNode : null) {
		if (tree.isElementNode(p) && p.tagName === 'form') return true;
	}
	return false;
}
