/**
 * Variables — the values the installed payload declares, and what this client stores for them.
 *
 * The form is GENERATED from the manifest's own `schema.variables` tree: a container becomes a group,
 * a declaration becomes a control chosen from its `type` — one of the five the runtime accepts — and
 * validation stays the BACKEND's job. Two scopes exist and are never mixed: the PROFILE root (what
 * every session reads) and one SESSION's overrides (what that session reads instead).
 */

import { api } from '../core/api.js';
import { store } from '../core/state.js';
import { createSelectionLookup, describeEnumOptions, displayLabel, enumChoices, offersChoices } from '../core/enums.js';
import { normalizeValue } from '../core/variables-schema.js';
import { el, input, replace, select } from '../core/ui.js';
import { pageHeader, panel } from '../components/card.js';
import { createDatetimePicker } from '../components/datetime-picker.js';
import { actionButton, formActions, messageSlot, setMessage } from '../components/form.js';
import { loadingState, emptyState, errorState } from '../components/states.js';

const DECLARED_TYPES = ['string', 'number', 'boolean', 'array', 'object', 'datetime'];
const text = (value) => (value === null || value === undefined || value === '' ? '\u2014' : String(value));

/** Reads a nested value by segment, without inventing one. */
function at(source, segments) {
  let cursor = source;
  for (const segment of segments) {
    if (cursor === null || typeof cursor !== 'object' || !Object.prototype.hasOwnProperty.call(cursor, segment)) {
      return undefined;
    }
    cursor = cursor[segment];
  }
  return cursor;
}

/** A declaration is a VALUE when its own `type` names a type — the backend's own rule. */
const isValueDeclaration = (node) => node !== null && typeof node === 'object' && typeof node.type === 'string';

export default {
  title: 'Variables',

  async render(root) {
    root.append(
      pageHeader({
        eyebrow: 'Configuration',
        title: 'Variables',
        desc: 'Values declared by the installed payload’s manifest, stored locally and served to the payload through IFY.',
        actions: [actionButton('Refresh', { run: async () => load() })]
      })
    );

    const scopeSlot = el('div', { class: 'page-stack' });
    const bodySlot = el('div', { class: 'page-stack' });
    root.append(scopeSlot, bodySlot);

    /** The scope a save writes to: '' is the profile root, otherwise a local session id. */
    let scope = '';

    await store.refresh();
    await load();

    async function load() {
      replace(bodySlot, loadingState('Reading the declared variables\u2026'));

      let document = null;
      try {
        document = await api.get(`/api/variables${scope ? `?session=${encodeURIComponent(scope)}` : ''}`);
      } catch (error) {
        replace(scopeSlot, scopePanel());
        replace(
          bodySlot,
          errorState({
            title: 'The variables could not be read',
            message: error?.message ?? 'the request failed',
            method: 'GET',
            path: '/api/variables',
            onRetry: () => load()
          })
        );
        return;
      }

      const variables = document.variables ?? {};
      replace(scopeSlot, scopePanel(variables));
      replace(bodySlot, ...sections(variables));
    }

    /** The scope selector: the profile root, or one session's overrides. */
    function scopePanel(variables = null) {
      const sessions = store.data.sessions?.sessions ?? [];
      const options = [
        { value: '', label: 'Profile — every session' },
        ...sessions.map((session) => ({ value: session.id, label: `${session.label || session.id} · ${session.mode}` }))
      ];

      const picker = select(options, {
        value: scope,
        title: 'Which values this page shows and writes',
        onchange: (event) => {
          scope = event.target.value;
          load();
        }
      });

      return panel({
        title: 'Scope',
        desc: 'A session override wins over the profile value for the same declared path. Anything not overridden falls back to the profile.',
        content: [
          formActions(picker),
          variables && variables.sessionId
            ? el('div', { class: 'notice', text: `Editing session ${variables.sessionId}. These are the values it would read.` })
            : null
        ]
      });
    }

    function sections(variables) {
      if (variables.ok !== true) {
        return [
          emptyState({
            title: 'No payload is declaring variables',
            message: variables.message ?? 'the active payload is not available',
            action: actionButton('Open payload', {
              size: 'sm',
              run: async () => {
                location.hash = '/payload';
              }
            })
          })
        ];
      }

      const validation = (variables.sessionId ? variables.effectiveValidation : variables.validation) ?? {
        ok: true,
        errors: []
      };

      return [
        panel({
          title: 'Declared variables',
          desc: `${variables.payload?.id ?? 'payload'}@${variables.payload?.version ?? '\u2014'} · ${text(variables.section)}`,
          accent: true,
          content: variables.declared
            ? formFor(variables.declared, variables)
            : emptyState({ title: 'This payload declares no variables' })
        }),

        panel({
          title: 'Validation',
          desc: 'The backend’s verdict on the stored values. A rejected value is reported without being quoted.',
          content:
            validation.ok === true
              ? el('div', { class: 'notice', text: 'Every stored value satisfies its declaration.' })
              : el(
                  'div',
                  { class: 'notice is-error' },
                  el('div', { text: `${(validation.errors ?? []).length} problem(s):` }),
                  ...(validation.errors ?? []).map((error) => el('div', { text: `· ${error}` }))
                )
        })
      ];
    }

    // ---- the generated form -------------------------------------------------

    /** One group per declared container, one row per declared value. */
    function formFor(declared, variables) {
      return renderContainer(declared, [], variables);
    }

    function renderContainer(node, segments, variables) {
      const children = [];

      for (const [name, spec] of Object.entries(node)) {
        const path = [...segments, name];
        if (isValueDeclaration(spec)) children.push(valueRow(path, spec, variables));
        else if (spec && typeof spec === "object") children.push(renderContainer(spec, path, variables));
      }

      if (segments.length === 0) return el("div", { class: "page-stack" }, ...children);

      return el(
        "div",
        { class: "var-group" },
        el("div", { class: "var-group-title", text: segments.join(".") }),
        ...children
      );
    }

    /** One declared value: its path, its control, and the two actions that write it. */
    function valueRow(segments, spec, variables) {
      const fullPath = ["schema", "variables", ...segments].join(".");
      const source = variables.sessionId ? variables.effective : variables.values;
      const current = at(source, segments);
      const overridden = (variables.overrides ?? []).some((entry) => entry.path === fullPath);
      const message = messageSlot();

      const { control, read } = controlFor(spec, current, createSelectionLookup(variables.declared, source), segments);

      const save = actionButton(variables.sessionId ? "Save override" : "Save", {
        size: "sm",
        run: async () => {
          setMessage(message, "");
          const parsed = read();
          if (parsed.error) {
            setMessage(message, parsed.error, "error");
            return;
          }
          const body = { path: fullPath, value: parsed.value };
          if (variables.sessionId) body.session = variables.sessionId;
          const result = await api.put("/api/variables", body);
          if (result.ok !== true) {
            setMessage(message, result.message ?? result.error ?? "the value was refused", "error");
            return;
          }
          await load();
        }
      });

      const remove = actionButton(variables.sessionId ? "Clear" : "Remove", {
        size: "sm",
        run: async () => {
          setMessage(message, "");
          await api.del(
            `/api/variables?path=${encodeURIComponent(fullPath)}${variables.sessionId ? `&session=${encodeURIComponent(variables.sessionId)}` : ""}`
          );
          await load();
        }
      });

      return el(
        "div",
        { class: "var-row" },
        el(
          "div",
          { class: "var-path" },
          el("code", { text: segments.join(".") }),
          el(
            "div",
            { class: "var-meta" },
            el("span", { class: "badge badge-draft", text: spec.type }),
            spec.required === true ? el("span", { class: "badge badge-warning", text: "required" }) : null,
            Array.isArray(spec.enum) ? el("span", { class: "badge badge-idle", text: `${spec.enum.length} allowed` }) : null,
            overridden ? el("span", { class: "badge badge-active", text: "session" }) : null
          ),
          message
        ),
        control,
        el("div", { class: "var-actions" }, save, remove)
      );
    }

    /**
     * The control for one declaration, and the reader that turns what the user typed into the value
     * the API expects. Nothing is coerced silently: an empty input is "no value" (use Remove), and a
     * number that is not a number is reported instead of being sent as null.
     *
     * An ENUM is a select of the manifest's own options. Its `label` is what is shown and the option's
     * WHOLE value — primitive or object — is what is written, so an object-valued selection is never
     * reduced to an inner field. `selections` resolves the `under` criteria the manifest declared: an
     * option the current values do not satisfy is not offered, while a value already stored for one
     * stays visible so this scope's own data is never silently dropped.
     */
    function controlFor(spec, current, selections, segments = []) {
      const value = current === undefined ? "" : current;

      const declared = describeEnumOptions(spec, selections) ?? [];
      if (declared.length > 0 && offersChoices(spec.enum, spec.type)) {
        // The value this scope already holds is ALWAYS represented — as the option it still equals, or as
        // an entry built from the value itself when this payload's options no longer carry it.
        const { visible, current: held } = enumChoices(declared, {
          value,
          configured: value !== "",
        });

        if (visible.length === 0) {
          return {
            control: el("div", {
              class: "notice is-warning",
              text: "Every option of this variable is excluded by the values this scope already holds. Change those values first.",
            }),
            read: () => ({ error: "every option is excluded by the values this scope already holds" }),
          };
        }

        const byKey = new Map(visible.map((choice, index) => [String(index), choice]));
        const control = select(
          [
            { value: "", label: "— not set —" },
            ...visible.map((choice, index) => ({
              value: String(index),
              label: choice.label || displayLabel(choice.value),
            })),
          ],
          { value: held ? String(visible.indexOf(held)) : "" }
        );
        return {
          control,
          read: () => {
            const choice = byKey.get(control.value);
            if (!choice) return { error: "a value is required — use Remove to clear it" };
            // A value this payload no longer offers is never written back: it stays stored until the
            // operator chooses one of the options.
            if (choice.stale === true) {
              return { error: "this stored value is no longer one of the payload's options — choose one to replace it" };
            }
            return { value: choice.value };
          },
        };
      }

      if (spec.type === "datetime") {
        // A DATETIME declaration is a set of days, each with its own times — the custom IFY picker, never
        // the browser's one-day date input. `read()` goes through `normalizeValue`, so this control can
        // never hand the API a value the declaration would refuse.
        const picker = createDatetimePicker({
          value: current === undefined || current === null ? [] : current,
          label: segments.join("."),
          required: spec.required === true
        });
        return { control: picker.root, read: () => normalizeValue(spec, picker.value) };
      }

      if (spec.type === "boolean") {
        const control = select(
          [
            { value: "", label: "— not set —" },
            { value: "true", label: "true" },
            { value: "false", label: "false" }
          ],
          { value: value === "" ? "" : String(value) }
        );
        return {
          control,
          read: () => {
            if (control.value === "") return { error: "a value is required — use Remove to clear it" };
            return { value: control.value === "true" };
          }
        };
      }

      if (spec.type === "array" || spec.type === "object") {
        const control = input({ value: value === "" ? "" : JSON.stringify(value), mono: true });
        return {
          control,
          read: () => {
            const raw = control.value.trim();
            if (raw === "") return { error: "a value is required — use Remove to clear it" };
            try {
              const parsed = JSON.parse(raw);
              const okShape = spec.type === "array" ? Array.isArray(parsed) : parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
              if (!okShape) return { error: `this declaration takes ${spec.type === "array" ? "a JSON array" : "a JSON object"}` };
              return { value: parsed };
            } catch {
              return { error: "this is not valid JSON" };
            }
          }
        };
      }

      if (spec.type === "number") {
        const control = input({ type: "number", value: value === "" ? "" : String(value), mono: true });
        return {
          control,
          read: () => {
            const raw = control.value.trim();
            if (raw === "") return { error: "a value is required — use Remove to clear it" };
            const number = Number(raw);
            if (!Number.isFinite(number)) return { error: "this is not a number" };
            return { value: number };
          }
        };
      }

      if (!DECLARED_TYPES.includes(spec.type)) {
        return {
          control: el("div", { class: "notice is-warning", text: `type “${text(spec.type)}” is not one the runtime accepts` }),
          read: () => ({ error: "this declaration cannot be written from the panel" })
        };
      }

      const control = input({ value: value === "" ? "" : String(value) });
      return {
        control,
        read: () => {
          if (control.value === "") return { error: "a value is required — use Remove to clear it" };
          return { value: control.value };
        }
      };
    }
  }
};
