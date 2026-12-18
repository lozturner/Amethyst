# App Replay

**What it is for:** point it at a web app and it uses the app like a person —
clicks every link and button it can find, screenshots every screen it reaches —
then draws a process map of the whole app: screens as cards, clicks as arrows,
with dead links, error pages and script errors flagged in red.

```
node replay.js https://example.com/ --out replay-out --max-states 30 --depth 2 --max-actions 20
open replay-out/index.html
```

| Option | Meaning | Default |
|---|---|---|
| `--out` | folder for `index.html`, `map.json`, `shots/` | `replay-out` |
| `--max-states` | stop after this many distinct screens | 40 |
| `--depth` | clicks away from the start to explore | 3 |
| `--max-actions` | clickable things tried per screen | 30 |
| `--all-origins` | also follow links to other sites | off |

How it decides two screens are the same: same address and at least 85% of the
visible lines of text shared, so rotating quotes and clocks don't make new screens.
`map.json` is the machine-readable map (screens, actions, edges, problems).

Limits: it only sees what is on screen. Logged-in areas, forms that need real
input, back-end rules and data storage are not mapped. Web apps only; a desktop
or phone app would need a screen-control driver in place of Playwright.
