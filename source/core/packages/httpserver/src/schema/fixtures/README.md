# JSON-Schema-Test-Suite

The JSON files under `draft2020-12/` and `LICENSE` are copies, byte for byte, from
<https://github.com/json-schema-org/JSON-Schema-Test-Suite>, tag `23.1.0`, commit
`ab4bd012fc9e536a55814f3f38e62bb28aa1dab3`:

- `tests/draft2020-12/*.json`, without `format.json`, which expects formats not to be enforced;
- `tests/draft2020-12/optional/format/` for the nine formats the engine enforces.

`../suite.test.ts` runs every file here and lists what is omitted, each with its reason. Biome does not
format the JSON files.
