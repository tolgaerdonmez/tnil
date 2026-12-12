# Agent secrets

This folder is a [cylinder](https://github.com/tolgaerdonmez/cylinder) secret store for this repository.
cylinder (the `cy` CLI) hands secrets to agents and scripts at run time, so no key lives in dotenv files, shell history or chat.

## What it holds

| Secret file | Key | Holds | Boxes that can decrypt it |
| --- | --- | --- | --- |
| `tolga` | `openrouter-api-key` | The repository owner's personal OpenRouter inference key `hackatum26-arch-agent` ($10 limit) | `tolga-mac` only |

The `tolga` file is the owner's personal key and is never shared: it stays encrypted to the owner's box `tolga-mac` alone, and no colleague's box is ever added to it.

The `llm` secret is no longer used: nothing in this repository reads it, and the owner may remove it together with its manifest entry.

The files here are encrypted with [sops](https://github.com/getsops/sops) and age:

- `recipients.toml`: the owner's and each box's age recipient, and which boxes each secret file is encrypted to.
- `.sops.yaml`: generated from `recipients.toml`; do not edit.
- `secrets/llm.sops.json` and `secrets/tolga.sops.json`: the encrypted values.
- `secrets.manifest` and `secrets.manifest.sig`: the ciphertext hashes, signed by the repository owner.

`cy` reads secrets only from the default branch (`main`) and only when the signed manifest covers the exact ciphertext, so a change on a branch has no effect until it is merged.
`cy secret list` shows file names, keys and boxes, never values.

Check the store at any time with:

```sh
cy secret verify tolgaerdonmez/hackatum26
```
