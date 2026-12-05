# @katnip-org/grammar

The TextMate grammar for Katnip (`.knip`), scope `source.katnip`. This is the one copy: the VS Code
extension, the web editor and the docs site all read it from here.

```bash
npm install @katnip-org/grammar
```

```js
// Vite: get a URL to load with vscode-textmate
import grammarUrl from "@katnip-org/grammar/katnip.tmLanguage.json?url";

// Or the JSON itself (Shiki, Astro/Starlight, Node)
import grammar from "@katnip-org/grammar/katnip.tmLanguage.json" with { type: "json" };
```

The grammar runs on Oniguruma, so a lookbehind must be fixed-length: `(?<=public\s+)` fails to load.
