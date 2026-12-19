import { ItemView, Notice, type ViewStateResult, type WorkspaceLeaf } from 'obsidian';
import { HwpHandsError, type BodyAddress, type DocumentLease, type HwpHandsApiV1, type State, type Table } from '../api';
import { collectLayoutFacts } from '../agent/layoutFacts';
import { addressKey } from '../agent/edit';
import { readRevisionTables } from '../agent/table-read';
import { compare, readCopySnapshot, readTemplateSnapshot } from '../agent/templateLeftovers';
import { diskInspectionFor, renderingEpoch } from '../manager';
import { getLocale, L, LT } from '../i18n/locale';
import {
  checkCommands, CheckInterruption, checkError, checkMarkdown, checkMessages, checkName, defaultTemplateFilters,
  filterLabels, hiddenCount, layoutPresentation, sameCheckDocument, sameCheckFile, TemplateReadError, templatePresentation,
  type CheckBinding, type CheckGroup, type CheckMove, type CheckPlace, type CheckPresentation, type CheckRow,
  type CheckState, type TemplateFilters,
} from './check-model';

export const CHECK_VIEW_TYPE = 'hwp-hands-check-view';
type Result = { state: State; stale: boolean; templateStale: boolean } & (
  { mode: 'layout'; model: CheckPresentation } |
  { mode: 'template'; comparison: ReturnType<typeof compare>; tree: Awaited<ReturnType<typeof readCopySnapshot>>['tree'];
    template: { path: string; sha256: string; mtime: number }; dirtyTemplate: boolean }
);

interface CheckHost {
  api: HwpHandsApiV1;
  hasCheckDocumentView(path: string): boolean;
  openCheckDocument(path: string, signal?: AbortSignal): Promise<State | undefined>;
  moveToCheckPlace(binding: CheckBinding, place: CheckPlace, signal: AbortSignal): Promise<CheckMove>;
  chooseCheckTemplate(path: string, choose: (path: string) => void): void;
  checkFileMtime(path: string): number | undefined;
  offerSaveOnClose(path: string): void;
}

const button = (parent: HTMLElement, label: string, onClick: () => void) => {
  const el = parent.createEl('button', { text: label, attr: { type: 'button' } });
  el.onclick = onClick;
  return el;
};

type Running = { controller: AbortController; config: CheckState; state?: State; epoch?: number };
type Restore = { open: Map<string, boolean>; limit: Map<string, number>; scroll: number; row?: { key: string; top: number } };
const rowKey = (row: CheckRow) => JSON.stringify([row.kind, row.kind === 'page' ? row.location : row.text || row.location]);

export class HwpCheckView extends ItemView {
  private config: CheckState = { mode: 'layout', path: '' };
  private result?: Result;
  private running?: Running;
  private generation = 0;
  private moveController?: AbortController;
  private readonly pending = new Set<Promise<void>>();
  private filters: TemplateFilters = { ...defaultTemplateFilters };
  private alive = false;
  private unsubscribe?: () => void;
  private status = '';
  private statusEl?: HTMLElement;
  private resultsEl?: HTMLElement;
  private scrollEl?: HTMLElement;
  private lastRow?: string;
  private rowElements = new Map<string, HTMLElement>();
  private groupElements = new Map<string, HTMLDetailsElement>();
  private limits = new Map<string, number>();
  private restore?: Restore;
  private moveButtons: HTMLButtonElement[] = [];

  constructor(leaf: WorkspaceLeaf, private readonly host: CheckHost) { super(leaf); }
  getViewType(): string { return CHECK_VIEW_TYPE; }
  getDisplayText(): string { return L({ ko: 'HWP Hands 점검', en: 'HWP Hands checks' }); }
  getIcon(): string { return 'list-checks'; }
  getState(): Record<string, unknown> { return { ...this.config }; }
  async setState(raw: unknown, result: ViewStateResult): Promise<void> {
    await super.setState(raw, result);
    const value = (raw ?? {}) as Partial<CheckState>;
    this.configure({
      mode: value.mode === 'template' ? 'template' : 'layout',
      path: typeof value.path === 'string' ? value.path : '',
      template: typeof value.template === 'string' ? value.template : undefined,
    }, false);
  }

  async onOpen(): Promise<void> {
    this.alive = true;
    this.unsubscribe = this.host.api.events.on('*', event => {
      const run = this.running;
      if (run?.state && (event.state.path === run.state.path || event.oldPath === run.state.path)) {
        if (event.type === 'closed') this.interrupt('closed');
        else if (event.type === 'renamed' || event.type === 'reloaded' || !sameCheckDocument(run.state, event.state))
          this.interrupt('changed');
      }
      const result = this.result;
      if (result && (event.state.path === result.state.path || event.oldPath === result.state.path) &&
          (event.type === 'closed' || event.type === 'renamed' || event.type === 'reloaded' || !sameCheckDocument(result.state, event.state))) {
        this.lockMovement();
      }
    });
    this.registerEvent(this.app.workspace.on('layout-change', () => {
      const run = this.running;
      if (run?.state && !this.host.hasCheckDocumentView(run.state.path)) this.interrupt('closed');
    }));
    this.registerEvent(this.app.vault.on('modify', file => this.templateChanged(file.path)));
    this.registerEvent(this.app.vault.on('delete', file => this.templateChanged(file.path)));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (!this.alive) return;
      const renamed = (path?: string) => path === oldPath ? file.path
        : path?.startsWith(oldPath + '/') ? file.path + path.slice(oldPath.length) : path;
      const path = renamed(this.config.path)!, template = renamed(this.config.template);
      if (this.config.template && template !== this.config.template) this.templateChanged(this.config.template);
      if (path === this.config.path && template === this.config.template) return;
      if (path !== this.config.path) {
        if (this.running) this.interrupt('changed');
        if (this.result) this.lockMovement();
      }
      this.config = { ...this.config, path, template };
      this.app.workspace.requestSaveLayout();
      this.draw(true);
    }));
    this.draw();
  }

  async onClose(): Promise<void> { await this.disposeChecks(); }
  async disposeChecks(): Promise<void> {
    this.alive = false;
    this.interrupt('stopped');
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    await Promise.allSettled(this.pending);
  }

  private configure(config: CheckState, persist = true): void {
    if (config.mode === this.config.mode && config.path === this.config.path && config.template === this.config.template) return;
    this.interrupt('stopped');
    this.config = config;
    this.result = undefined;
    this.status = '';
    this.restore = undefined;
    this.lastRow = undefined;
    this.limits.clear();
    this.filters = { ...defaultTemplateFilters };
    if (persist) this.app.workspace.requestSaveLayout();
    this.draw();
  }

  showCheck(config: CheckState): void {
    this.configure(config);
    this.start();
  }

  private interrupt(reason: keyof typeof checkMessages): void {
    this.generation++;
    this.moveController?.abort(new CheckInterruption(reason));
    const run = this.running;
    if (!run) return;
    this.running = undefined;
    run.controller.abort(new CheckInterruption(reason));
    this.status = L(checkMessages[reason]);
    this.draw(true);
  }

  private templateChanged(path: string): void {
    if (!this.alive) return;
    if (this.running?.config.mode === 'template' && this.running.config.template === path) this.interrupt('templateInterrupted');
    if (this.result?.mode === 'template' && this.result.template.path === path) {
      this.result.templateStale = true;
      this.draw(true);
    }
  }

  private lockMovement(): void {
    if (this.result) this.result.stale = true;
    this.moveController?.abort(new CheckInterruption('stale'));
    this.status = L(checkMessages.stale);
    this.statusEl?.setText(this.status);
    for (const el of this.moveButtons) el.disabled = true;
  }

  private chooseTemplate(): void {
    const path = this.config.path, generation = this.generation;
    this.host.chooseCheckTemplate(path, template => {
      if (this.alive && generation === this.generation && path === this.config.path)
        this.showCheck({ mode: 'template', path, template });
    });
  }

  private swap(): void {
    const { path, template } = this.config;
    if (!template) return;
    if (sameCheckFile(path, template)) {
      this.status = L(checkMessages.sameFile);
      this.statusEl?.setText(this.status);
      return;
    }
    this.showCheck({ mode: 'template', path: template, template: path });
  }

  private start(): void {
    if (!this.alive || !this.config.path || (this.config.mode === 'template' && !this.config.template)) return;
    this.interrupt('stopped');
    this.restore = this.result ? this.captureRestore() : this.restore;
    this.result = undefined;
    const run: Running = { controller: new AbortController(), config: { ...this.config } };
    this.running = run;
    const generation = this.generation;
    const current = () => this.alive && generation === this.generation;
    this.status = L({ ko: '문서를 확인하는 중…', en: 'Checking the document…' });
    this.draw();
    const work = this.run(run, current);
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  private async run(run: Running, current: () => boolean): Promise<void> {
    const { config: { mode, path, template }, controller: { signal } } = run;
    const api = this.host.api;
    let lease: DocumentLease | undefined;
    let completed: Result | undefined;
    const check = () => {
      signal.throwIfAborted();
      if (!this.host.hasCheckDocumentView(path)) throw new CheckInterruption('closed');
      if (run.epoch !== undefined && run.epoch !== renderingEpoch(api, path)) throw new CheckInterruption('changed');
    };
    const verify = async (state: State) => {
      check();
      const live = await api.documents.state(path);
      check();
      if (!sameCheckDocument(state, live)) throw new CheckInterruption('changed');
    };
    let lastYield = performance.now();
    const stage = async () => {
      if (performance.now() - lastYield >= 16) {
        await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        lastYield = performance.now();
      }
      check();
    };
    try {
      if (mode === 'template' && template && sameCheckFile(path, template)) throw new CheckInterruption('sameFile');
      const opened = await this.host.openCheckDocument(path, signal);
      signal.throwIfAborted();
      if (!opened) throw new CheckInterruption('closed');
      run.state = opened;
      check();
      lease = await api.documents.acquire(path);
      check();
      const state = lease.state;
      if (!sameCheckDocument(opened, state)) throw new CheckInterruption('changed');
      if (mode === 'layout') {
        run.epoch = renderingEpoch(api, path);
        const addresses = new Map<string, BodyAddress>();
        const data = await collectLayoutFacts(api, {
          state, id: 'check', meta: {},
          handles: () => paragraph => {
            const key = addressKey(paragraph.address);
            addresses.set(key, paragraph.address);
            return key;
          },
          tables: (): Promise<Table[]> => readRevisionTables(api, state, (expected, actual) => {
            if (expected.sessionId !== actual.sessionId || expected.revision !== actual.revision) throw new CheckInterruption('changed');
          }, signal),
        }, getLocale(), signal, (page, total) => {
          check();
          this.statusEl?.setText(LT({ ko: () => `${page}/${total}쪽`, en: () => `${page}/${total} pages` }));
        });
        await verify(state);
        completed = { mode, state, stale: false, templateStale: false, model: layoutPresentation(data, addresses, getLocale()) };
      } else {
        const templatePath = template!;
        const mtime = this.host.checkFileMtime(templatePath);
        const disk = diskInspectionFor(api);
        const dirtyTemplate = api.documents.list().some(s => s.path === templatePath && s.dirty);
        this.statusEl?.setText(L({ ko: '견본을 읽는 중…', en: 'Reading the template…' }));
        const read = async () => {
          if (!disk || mtime === undefined) throw new HwpHandsError('NOT_FOUND', L({ ko: '견본 파일을 찾을 수 없습니다.', en: 'The template file could not be found.' }));
          return disk(templatePath, async (sha256, parse) => {
            check();
            return { sha256, snapshot: await readTemplateSnapshot(async () => {
              const engine = await parse();
              await stage();
              return engine;
            }, signal) };
          });
        };
        const { sha256, snapshot } = await read().catch(error => {
          signal.throwIfAborted();
          if (error instanceof CheckInterruption) throw error;
          throw new TemplateReadError(error);
        });
        await stage();
        await verify(state);
        this.statusEl?.setText(L({ ko: '사본을 읽는 중…', en: 'Reading the copy…' }));
        const copy = await readCopySnapshot(api, path, state.revision, signal);
        await stage();
        await verify(state);
        this.statusEl?.setText(L(checkCommands.compare));
        await new Promise<void>(resolve => window.setTimeout(resolve, 0));
        check();
        const comparison = compare(snapshot, copy);
        await stage();
        await verify(state);
        if (this.host.checkFileMtime(templatePath) !== mtime) throw new CheckInterruption('templateInterrupted');
        completed = { mode, state, stale: false, templateStale: false, comparison, tree: copy.tree,
          template: { path: templatePath, sha256, mtime: mtime! }, dirtyTemplate };
      }
      this.status = '';
    } catch (error) {
      if (current()) this.status = checkError(error, getLocale(), [path, template ?? '']);
    } finally {
      if (lease) {
        try { await lease.release(); }
        catch (error) {
          if (current()) this.status = checkError(error, getLocale(), [path]);
        } finally {
          if (!this.host.hasCheckDocumentView(path)) this.host.offerSaveOnClose(path);
        }
      }
      if (current()) {
        if (completed) {
          try { check(); }
          catch (error) {
            completed = undefined;
            this.status = checkError(error, getLocale(), [path, template ?? '']);
          }
        }
        this.result = completed;
        this.running = undefined;
        const restore = this.restore;
        this.draw();
        if (completed) this.restore = undefined;
        this.restorePosition(restore, true);
      }
    }
  }

  private captureRestore(): Restore {
    const scroll = this.scrollEl;
    const last = this.lastRow && this.rowElements.get(this.lastRow);
    return { open: new Map([...this.groupElements].map(([id, el]) => [id, el.open])), limit: new Map(this.limits),
      scroll: scroll?.scrollTop ?? 0, row: last && scroll && this.lastRow ?
        { key: this.lastRow, top: last.getBoundingClientRect().top - scroll.getBoundingClientRect().top } : undefined };
  }

  private restorePosition(saved: Restore | undefined, useRow: boolean): void {
    const scroll = this.scrollEl;
    if (!saved || !scroll) return;
    for (const [id, open] of saved.open) {
      const group = this.groupElements.get(id);
      if (group) group.open = open;
    }
    const row = useRow && saved.row && this.rowElements.get(saved.row.key);
    scroll.scrollTop = saved.scroll;
    if (row && saved.row && row.getClientRects().length)
      scroll.scrollTop += row.getBoundingClientRect().top - scroll.getBoundingClientRect().top - saved.row.top;
  }

  private draw(preserve = false): void {
    if (!this.alive) return;
    const saved = preserve ? this.captureRestore() : undefined;
    const root = this.contentEl;
    root.empty();
    root.addClass('hwp-check-view');
    const header = root.createDiv({ cls: 'hwp-check-header' });
    const { path, mode, template } = this.config;
    if (path) header.createEl('h3', { text: checkName(path), attr: { title: path } });
    const tools = header.createDiv({ cls: 'hwp-check-actions' });
    const select = tools.createEl('select', { attr: { 'aria-label': L({ ko: '점검 방식', en: 'Check mode' }) } });
    select.createEl('option', { value: 'layout', text: L(checkCommands.layout) });
    select.createEl('option', { value: 'template', text: L(checkCommands.compare) });
    select.value = mode;
    select.disabled = !path;
    select.onchange = () => this.configure({ ...this.config, mode: select.value === 'layout' ? 'layout' : 'template' });
    if (this.running) button(tools, L({ ko: '멈추기', en: 'Stop' }), () => this.interrupt('stopped'));
    else button(tools, L({ ko: '다시 실행', en: 'Run again' }), () => this.start()).disabled = !path || (mode === 'template' && !template);
    if (path && mode === 'template') {
      if (template) header.createDiv({ text: LT({
        ko: () => `견본 ‘${checkName(template)}’ → 사본 ‘${checkName(path)}’`,
        en: () => `Template ‘${checkName(template)}’ → copy ‘${checkName(path)}’`,
      }), attr: { title: template } });
      const choices = header.createDiv({ cls: 'hwp-check-actions' });
      button(choices, L({ ko: '견본 고르기', en: 'Choose template' }), () => this.chooseTemplate());
      if (template) button(choices, L({ ko: '서로 바꾸기', en: 'Swap' }), () => this.swap());
      if (template && (this.result?.mode === 'template' ? this.result.dirtyTemplate :
        this.host.api.documents.list().some(s => s.path === template && s.dirty))) {
        header.createDiv({ text: L({ ko: '견본은 디스크 저장본으로 비교합니다.', en: 'The comparison uses the template saved on disk.' }) });
      }
    }
    this.statusEl = header.createDiv({ cls: 'hwp-check-status', text: this.status, attr: { role: 'status' } });
    if (this.result?.stale && this.status !== L(checkMessages.stale)) header.createDiv({ text: L(checkMessages.stale) });
    if (this.result?.templateStale) header.createDiv({ text: L(checkMessages.templateChanged) });
    this.scrollEl = root.createDiv({ cls: 'hwp-check-scroll' });
    if (this.result?.mode === 'template') this.drawFilters(this.scrollEl);
    this.resultsEl = this.scrollEl.createDiv({ cls: 'hwp-check-results' });
    this.drawResults(saved ?? this.restore);
    this.restorePosition(saved, false);
  }

  private drawFilters(parent: HTMLElement): void {
    const fields = parent.createDiv({ cls: 'hwp-check-filters' });
    const search = fields.createEl('input', { type: 'search', value: this.filters.query,
      attr: { placeholder: L(filterLabels.query), 'aria-label': L(filterLabels.query) } });
    search.oninput = () => { this.filters.query = search.value; this.filterResults(); };
    for (const key of ['moved', 'hideRepeated', 'hideNeighbors'] as const) {
      const label = fields.createEl('label');
      const toggle = label.createEl('input', { type: 'checkbox' });
      toggle.checked = this.filters[key];
      toggle.onchange = () => { this.filters[key] = toggle.checked; this.filterResults(); };
      label.createSpan({ text: L(filterLabels[key]) });
    }
  }

  private filterResults(): void {
    const saved = this.captureRestore();
    this.drawResults(saved);
    this.restorePosition(saved, false);
  }

  private drawResults(saved?: Restore): void {
    const parent = this.resultsEl;
    const result = this.result;
    if (!parent) return;
    parent.empty();
    this.moveButtons = [];
    this.rowElements.clear();
    this.groupElements.clear();
    if (!result) return;
    const locale = getLocale();
    const template = result.mode === 'template' ? templatePresentation(result.comparison, result.tree, this.filters, locale) : undefined;
    const model = result.mode === 'layout' ? result.model : template!;
    const facts = [...model.facts];
    if (result.state.dirty) facts.push(L(checkMessages.unsaved, locale));
    if (template) parent.createDiv({ text: hiddenCount(template.hidden, locale) });
    for (const fact of facts) parent.createDiv({ text: fact, cls: 'hwp-check-fact' });
    for (const group of model.groups) this.drawGroup(parent, group, saved);
    const markdown = () => checkMarkdown({ ...model, facts }, locale, template ? this.filters : undefined, template?.hidden);
    button(parent, L({ ko: '복사', en: 'Copy' }), () => void this.copy(markdown()));
  }

  private drawGroup(parent: HTMLElement, group: CheckGroup, saved?: Restore): void {
    const details = parent.createEl('details', { cls: 'hwp-check-group' });
    details.open = saved?.open.get(group.id) ?? group.open ?? false;
    this.groupElements.set(group.id, details);
    details.createEl('summary', { text: group.label });
    if (group.facts) details.createDiv({ text: group.facts, cls: 'hwp-check-fact' });
    if (!group.rows.length) {
      details.createDiv({ text: L({ ko: '없음', en: 'None' }) });
      return;
    }
    const rows = details.createDiv();
    let shown = 0;
    const more = button(details, L({ ko: '더 보기', en: 'Show more' }), () => append(shown + 100));
    const append = (limit: number) => {
      for (const row of group.rows.slice(shown, limit)) this.drawRow(rows, row);
      shown = Math.min(limit, group.rows.length);
      this.limits.set(group.id, limit);
      more.hidden = shown >= group.rows.length;
    };
    append(saved?.limit.get(group.id) ?? 100);
  }

  private drawRow(parent: HTMLElement, row: CheckRow): void {
    const el = parent.createDiv({ cls: 'hwp-check-row' });
    const key = rowKey(row);
    if (!this.rowElements.has(key)) this.rowElements.set(key, el);
    const label = [row.location, row.text, ...row.marks].filter(Boolean).join(' · ');
    const action = (parent: HTMLElement, label: string, place?: CheckPlace) => {
      const el = button(parent, label, () => { this.lastRow = key; void this.move(place); });
      el.disabled = !!this.result?.stale;
      this.moveButtons.push(el);
      return el;
    };
    action(el, label, row.place).addClass('hwp-check-row-action');
    if (row.candidates?.length) {
      const list = el.createDiv({ cls: 'hwp-check-actions' });
      for (const candidate of row.candidates) action(list, candidate.label + (candidate.matches ? ' ✓' : ''), candidate.place);
    }
  }

  private async move(place?: CheckPlace): Promise<void> {
    const result = this.result;
    if (!result || result.stale) return;
    this.moveController?.abort(new CheckInterruption('stopped'));
    const navigation = this.moveController = new AbortController();
    try {
      const outcome = place ? await this.host.moveToCheckPlace(result.state, place, navigation.signal) : 'missing';
      if (navigation.signal.aborted || result !== this.result) return;
      if (outcome === 'changed') this.lockMovement();
      else if (outcome !== 'moved') new Notice(L(checkMessages[outcome]));
    } catch (error) {
      if (!navigation.signal.aborted && result === this.result)
        new Notice(checkError(error, getLocale(), [result.state.path]));
    }
  }

  private async copy(markdown: string): Promise<void> {
    try {
      await this.contentEl.win.navigator.clipboard.writeText(markdown);
      new Notice(L({ ko: '결과를 복사했습니다.', en: 'Results copied.' }));
    } catch {
      new Notice(L({ ko: '클립보드에 복사할 수 없습니다.', en: 'Could not copy to the clipboard.' }));
    }
  }
}
