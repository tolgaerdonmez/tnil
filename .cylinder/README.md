# Agent secrets

This folder is a [cylinder](https://github.com/tolgaerdonmez/cylinder) secret store for this repository.
cylinder (the `cy` CLI) hands secrets to agents and scripts at run time, so no key lives in dotenv files, shell history or chat.

## What it holds

| Secret file | Key | Holds | Boxes that can decrypt it |
| --- | --- | --- | --- |
| `tolga` | `openrouter-api-key` | The repository owner's personal OpenRouter inference key `hackatum26-arch-agent` ($10 limit) | `tolga-mac` only |

The `tolga` file is the owner's personal key and is never shared: it stays encrypted to the owner's box `tolga-mac` alone, and no colleague's box is ever added to it (`cy box add … --file llm` only, never `--file tolga`).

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

## Get access as a colleague

1. Install cylinder on your machine and set the repository owner's signing key in `~/.config/cylinder/cylinder.toml`, so your `cy` trusts this store's signed manifest:

   ```toml
   [plugins.secrets-sops.config]
   owner_key = "41643c5e4da3137b39c9aa85f4d09aadaf25563c2a216ce4e92de100866b15cc"
   ```

2. Print your box's age recipient (your private identity is never printed) and send the `age1…` line to the repository owner:

   ```sh
   cy box identity
   ```

3. The owner registers your box, which re-encrypts the file to it and re-signs the manifest (this needs the owner passphrase), then commits and pushes `.cylinder/` through a PR to `main`:

   ```sh
   cy box add <your-box> --recipient age1… --file llm
   ```

4. After that PR is merged, `cy secret list` shows your box on `llm`.
