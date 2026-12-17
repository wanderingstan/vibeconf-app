# Vendored for the local whiteboard (#976)

Unmodified copies from npm, apart from the removed `sourceMappingURL` comment
(the maps are not shipped). The same libraries the website's board uses, so a
board looks the same whichever one draws it.

| file | package | license |
| --- | --- | --- |
| `marked.umd.js` | marked 17.0.6 (`lib/marked.umd.js`) | MIT, `LICENSE-marked.md` |
| `purify.min.js` | dompurify 3.5.1 (`dist/purify.min.js`) | Apache-2.0 or MPL-2.0, `LICENSE-dompurify` |

Mermaid (about 3 MB) is not vendored: `board.js` loads mermaid 11.12.3 from
jsDelivr only when a board has a diagram, pinned by its sha384 integrity hash.
To bump it, change the version and the hash together:

```sh
curl -sSL https://cdn.jsdelivr.net/npm/mermaid@<version>/dist/mermaid.min.js \
  | openssl dgst -sha384 -binary | openssl base64 -A
```
