<div align="center">

# Self Edit Context

> **Your agent cleans up its own context, mid-run. Nothing is lost.**

[![Pi extension](https://shieldcn.dev/badge/pi-extension.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![npm version](https://shieldcn.dev/npm/%40giladbarnea%2Fpi-self-edit-context.svg?variant=secondary)](https://www.npmjs.com/package/@giladbarnea/pi-self-edit-context)
[![CI tests](https://shieldcn.dev/github/ci/giladbarnea/pi-self-edit-context.svg?workflow=test.yml&branch=main&variant=secondary)](https://github.com/giladbarnea/pi-self-edit-context/actions/workflows/test.yml)
[![Pi 1.10 and 1.11](https://shieldcn.dev/badge/Pi-1.10_%7C_1.11.svg?variant=secondary)](https://github.com/earendil-works/pi)
[![TypeScript](https://shieldcn.dev/badge/typescript.svg?logo=typescript&variant=secondary)](https://www.typescriptlang.org/)
[![MIT license](https://shieldcn.dev/github/license/giladbarnea/pi-self-edit-context.svg?variant=secondary)](https://github.com/giladbarnea/pi-self-edit-context/blob/main/LICENSE)

Compaction replaces older history with one summary. Self Edit Context lets the agent keep the original messages it needs, fold the rest and restore them later.

</div>

---

## Install

```sh
pi install npm:@giladbarnea/pi-self-edit-context
```

Pi 1.10 & 1.11 · Node ≥ 22.19 · no API key or extra model.

Then ask the agent to fit its context. It has three tools and a skill; there are no slash commands.

---

## Fold, don't forget

- **Edits, not deletions:** they change what Pi sends from the next request on. The session file keeps every original, and edits survive resume.
- **Fold without filler:** keep a note for future curators, and leave a summary in the conversation only when it helps the agent. Restore one entry or the whole range.
- **Costs shown up front:** a dry run reports the tokens freed and how much prompt cache the edit rewrites, then applies as that exact plan.
- **Refuses broken requests:** an edit that would orphan a tool call or result, or break Anthropic's message order, changes nothing and names the entry at fault.

Not a way to erase secrets: the session file still holds them.

---

## Three tools

| Tool | What the agent does with it |
|---|---|
| `context_outline` | Sees its context as entries with IDs and sizes, under Pi's real usage meter. |
| `context_read` | Reads a long user message exactly, 4,000 characters per page. |
| `edit_context` | Replaces, folds or restores entries, in one batch. |

`edit_context` operations, by ID from the outline:

- **`{id, replacement}`:** replace an entry, thinking or text block with text, or remove it with `null`. For a call block, use `replacement: {arguments: {...}}` to edit its arguments without running it.
- **`{fold: callBlockId, note}`:** remove a call and its result. Other blocks stay.
- **`{foldRange: {from, to, note, summary?}}`:** fold the visible editable entries between the two IDs, inclusive. The note indexes the fold for curators. Only the optional summary replaces content in the conversation. To summarize just one entry, replace it.
- **`{dropThinking: {before, except?}}`:** drop older thinking blocks.
- **`{restore: entryId}`:** bring back the stored original and any tool partners, not the rest of a fold.
- **`{restoreRange: foldId}`:** restore a fold’s original members. Get the fold ID from `context_outline({hidden: true})`, which shows each fold where its entries were.

Add `dryRun: true` to preview; `{apply: planId}` commits that plan. Each result renders in the transcript as a compact table.

An outline that would bring the context to 90% of the model's window, or to Pi's auto-compaction point if that comes first, is refused, with the numbers and a way to work with it from a file instead. An outline a Code Mode script asks for enters the context only if the script prints it, so the script's output is measured the same way. Change the limit in Pi's `settings.json`, global or project: `{"selfEditContext": {"outlineGuardPercent": 95}}`. A change applies after `/reload` or a restart.

---

## A skill for what to keep

The bundled [`fit-context` skill](skills/fit-context/SKILL.md) asks two questions: what would the agent miss, and what could it do without?

- **A · Bounded task.** Read the first and current windows. Trace unclear decisions back to their sources.
- **B · Ongoing work.** Use Mode C on the first and current windows plus two to four recent predecessors.
- **C · Full history, on request.** Rebuild from the original messages, including material earlier fits removed. Review both what was lost and what stayed.

---

## Under the hood

- **Native edits:** queued edits return from Pi's `turn_end` as `context_edit` entries. Pi validates them and rebuilds the running agent's context.
- **Honest sizes:** the outline's header is Pi's own meter. Entry sizes are estimates at ~4 characters per token, counting only what Pi sends to the current model, so another model's thinking costs 0.
- **Stale outlines fold themselves:** an apply folds older outlines and reads that lose the prompt cache anyway.
- **Fold membership and notes** live in `self-edit-context.range` records, outside the conversation. They survive a reload. The original tool invocation remains part of the transcript.

### Works well with

- [`@giladbarnea/pi-simple-team`](https://github.com/giladbarnea/pi-simple-team): teammates see their context use with `get_context_window_usage`, and can fold it instead of handing off.
- [`@giladbarnea/pi-self-context-meter`](https://github.com/giladbarnea/pi-self-context-meter): the agent checks its runway before deciding to fold.
- [`@giladbarnea/pi-custom-footer`](https://github.com/giladbarnea/custom-footer): its loaded-skills row updates as context edits remove or restore skills.
- [`@giladbarnea/pi-context-auto-heads-up`](https://github.com/giladbarnea/pi-context-auto-heads-up): its configurable heads-ups (50%, 75%, 90% by default) can tell the agent when to fold.

---

## Development

```sh
npm ci
npm test
npm pack --dry-run
```

To try a checkout without installing: `pi -e ./index.ts`. To install one: `pi install .`, then `/reload`.

Tests run real `pi -p` sessions against a scripted model, in isolated homes, with no model calls. CI runs them on Pi 1.10.0 and 1.11.0.

A seeded monkey test drives ~40 random batches of folds, ranges, restores and edits, then checks that every request stays sendable under Anthropic's rules and that full restore brings every message back byte for byte.
