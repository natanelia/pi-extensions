# @nat/pi-cursor-omp

Native Cursor provider for Pi. Despite the historical package name, this extension does **not** invoke or require OMP at runtime.

It ports OMP 17.2.5's Cursor transport into a Pi provider:

- Cursor OAuth login and token refresh
- live model discovery through Cursor's protobuf API
- direct HTTP/2 Connect streaming
- text, thinking, images, conversation history, and checkpoints
- Cursor exec frames bridged to Pi's built-in `read`, `bash`, `edit`, `write`, `grep`, `find`, and `ls` tools

## Usage

Authenticate if Cursor credentials are not already stored:

```text
/login cursor
```

List current models:

```sh
pi --list-models cursor
```

Select a Cursor model by its base ID, for example:

```sh
pi --model cursor/gpt-5.6-luna
```

When Cursor exposes separate IDs for reasoning efforts (such as `-low`, `-medium`, `-high`, and `-xhigh`), the extension presents them as one model. Choose the effort with Pi's thinking-level control; the corresponding Cursor model ID is selected when sending the request.

## Debugging

Set `DEBUG_CURSOR=1` for request diagnostics or `DEBUG_CURSOR=2` for verbose frame diagnostics. Set `DEBUG_CURSOR_LOG` to write diagnostics to a file.

## Pi extension API limitations

Cursor's protocol waits for tool results inside the active model stream, so built-in tools execute in the provider bridge. The extension retains each result and replays it through Pi's agent loop, producing normal tool-call/result traces without executing the operation twice or starting a duplicate model turn.

Consequently:

- tool traces are emitted after Cursor finishes the provider stream;
- `tool_call` interceptors observe the replay after the operation has already run, so they cannot block it;
- third-party extension tools cannot be executed by the Cursor bridge.

Full custom-tool and pre-execution interceptor parity requires an executable-tool bridge in Pi's provider API.

## Attribution

The Cursor protocol implementation is adapted from [Oh My Pi](https://github.com/can1357/oh-my-pi) 17.2.5 under the MIT License. See [`LICENSE.oh-my-pi`](./LICENSE.oh-my-pi).
