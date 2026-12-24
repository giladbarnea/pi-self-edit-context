---
last_updated: 2026-12-24T23-48
description: How to fit a stopped session with offline.sh.
---

# Fit a stopped session

Use `offline.sh` in this folder. It is a shell file because its TypeScript code only runs inside Pi, so it starts a separate Pi to run it.

```sh
offline.sh read <session> > history.jsonl
offline.sh check <session> batch.json > window.jsonl
offline.sh apply <session> batch.json
```

`<session>` is the session file or the start of its ID. Only `apply` changes the session, so `read` and `check` are safe while the target runs.

## `read`

Prints the History to stdout, one line per Entry:

```jsonl
{"n":41,"id":"a290233c","time":"2026-12-22T21:32:18.540Z","role":"assistant","tokens":12,"content":[{"block":"a290233c.x0","type":"text","text":"Let me look."},{"block":"a290233c.c0","type":"toolCall","id":"toolu_01","name":"read","arguments":{"path":"notes.md"}}],"state":"visible"}
{"n":42,"id":"18e79f6f","time":"2026-12-22T21:32:18.544Z","role":"toolResult","tool":"read","tokens":5,"content":[{"block":"18e79f6f.n0","type":"text","text":"The launch is on Friday."}],"state":"replaced","original":[{"block":"18e79f6f.x0","type":"text","text":"# Notes\n…"}]}
{"n":43,"id":"bb81606a","time":"2026-12-22T21:32:18.729Z","role":"user","state":"removed","original":[{"block":"bb81606a.x0","type":"text","text":"Thanks!"}]}
```

`compacted` Entries look like `removed` ones. The Window's size and the leaf, the last Entry you have read, go to stderr.

## The batch

```json
{ "leaf": "<ID>", "mergeSystemMessages": true, "operations": ["<what edit_context takes>"] }
```

`mergeSystemMessages` is only available offline. Over time, a session stacks up system messages that update the prompt and the tools. They waste tokens and contradict each other. The merge leaves one, with the current prompt and tools.

## `check`

Tests the batch and prints the new Window in the same format. Like `apply`, it refuses:

- a call without its result, or a result without its call
- a Window that does not start with a user message
- a system message right after an assistant message, which Anthropic rejects
- an operation with the wrong shape, an unknown ID, or a target that an earlier operation removed
- a batch made before the Window was last edited

It cannot tell whether a valid batch removes something you need. Read the Window it prints for that.

## Steps

1. While the target works, `read`, write the batch and `check` it. Agree on a bounded pause.
2. After a completed turn, stop the target cleanly. Read the pane and verify the foreground process is the shell. `apply` refuses while a Pi with Self Edit has the session open, but it cannot see one without it or with an older version, which would silently lose the fit.
3. Run `apply` and let it finish. It keeps turns newer than `leaf`. Before it writes, it prints a `truncate` command. If `apply` is interrupted or fails, stop any Pi that has the session and run that command: it undoes the edit exactly, until the session's next turn. Later, it would cut off the newer turns, so `apply` the batch again instead.
4. Confirm the shell is still in front before reopening the same session. A command sent to a running Pi becomes a user message. After the restart, `read` again and check that the Entries you edited are still `replaced` or `removed`. If not, a Pi wrote from the old Window and hid the fit: stop it and `apply` the batch again. Verify the session's dependencies too.
