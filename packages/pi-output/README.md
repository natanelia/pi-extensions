# Pi output

The default is unchanged output. Opt in only for non-sensitive progress logs when repeated lines are not needed verbatim. The hook never runs or rewrites commands. It does not infer intent from natural language.

- Native Bash: append the shell comment `# pi-summary` after a space.
- Codemode: put `// pi-summary` on the first line. Call Bash once and return its output string. For example:

~~~js
// pi-summary
return (await tools.bash({command: "make test"})).output
~~~

The hook folds consecutive identical PASS, INFO or [INFO] progress lines into inclusive source ranges. It keeps every other line in order. It removes terminal formatting in the preview. The preview must fit in 4,000 characters. The original is the final text that Pi supplied, including the codemode header. Native limits still apply.

Do nothing for exact text, searches, reads, ranges, diffs, protocols, mixed batches, ambiguous data or sensitive data. Nested values stay unchanged. Pi errors, unrecognized shapes, known truncation notices, images and small outputs pass through. Bash keeps its structured result and status. Use `# pi-raw`, `// pi-raw`, a codemode options directive, or start with `PI_OUTPUT_RAW=1 pi-bolt` to bypass. A prompt with `pi-raw` also disables folding.

Read the path shown in the preview with `return await tools.read({path, offset: 1, limit: 100})`. Continue by line number. For byte comparison use the saved file directly. If the file is missing, report that the original is unavailable. Do not automatically repeat the command.

On Unix each working directory has a separate cache under the temporary directory. The extension checks directory ownership and permissions (0700), creates random exclusive files (0600), and verifies the saved text before replacing output. Storage failure leaves the original visible. Each save prunes files older than 24 hours and targets 128 files of at most 1 MiB each per workspace. Concurrent writers can briefly exceed this count. This is not isolation from other processes of the same user. Credential detection is a precaution, not a redactor.

Run `npm test -w @nat/pi-output` from the repository root.
