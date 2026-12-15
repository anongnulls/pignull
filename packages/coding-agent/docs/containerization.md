# Isolated environments

Use a sandbox, container or virtual machine when a task should have access to only a limited set of files and services. See [Project trust](security.md#understand-project-trust) for the separate decision about loading local resources.

## Choose an isolation method

| Method | Where code runs | What to check |
|---|---|---|
| A container or virtual machine | CLI, extensions, built-in tools and shell commands all run inside | Mounts, user permissions, networking and any supplied credentials |
| A managed sandbox with a provider proxy | CLI and tools run in the sandbox. The proxy may route inference separately. | Which provider requests the proxy allows and what data it can observe |
| A custom extension with remote tools | The CLI and extension run on the host. Only delegated operations run remotely. | Which tools, shell commands and environment variables cross the boundary |

A writable bind mount lets the agent change host files. Mounting a personal profile also exposes saved sessions, extensions and credentials. Prefer a disposable checkout, a dedicated profile and only the services required for this task.

## Build a local Docker image

Use a trusted Linux development image with the [source build prerequisites](../../../README.md), including a [patched Node.js release](../../../docs/INSTALL.md#all-platforms), npm, Bash, Git, `just`, a C11 compiler and XCB development headers. The example assumes a `node` user and group with a writable home. Dependency installation may use the network.

Save this as `Dockerfile` in a new, empty build directory.

```dockerfile
ARG BUILD_IMAGE
FROM ${BUILD_IMAGE}
USER root
RUN mkdir -p /tmp/pignull-src /workspace && chown node:node /tmp/pignull-src /workspace
USER node
WORKDIR /tmp/pignull-src
COPY --chown=node:node . .
RUN just install \
    && node packages/coding-agent/dist/bundle/cli.js --version
WORKDIR /workspace
ENTRYPOINT ["node", "/tmp/pignull-src/packages/coding-agent/dist/bundle/cli.js"]
```

Set `BUILD_IMAGE` to your chosen image and `BUILD_DIR` to the absolute path of that directory. From the repository root, copy only the tracked files from the commit you want to build.

```bash
git archive HEAD | tar -xf - -C "$BUILD_DIR"
docker build --build-arg BUILD_IMAGE="$BUILD_IMAGE" -t pignull-local "$BUILD_DIR"
docker run --rm --network none pignull-local --version
```

Check the output against the local build. The last command tests CLI startup without access to a model.

## Start a session

From the project directory, try a read-only workspace with networking disabled.

```bash
docker run --rm -it --network none \
  --mount "type=bind,src=$PWD,dst=/workspace,readonly" \
  pignull-local --offline --no-session --no-approve --no-context-files
```

Inside the terminal interface, run `!pwd`. Expect `/workspace`. Omit `readonly` only for a workspace that the agent should modify. Use a separate container-local volume under the configured `PIGNULL_HOME` if you want to persist settings or sessions. The default home under a disposable container will disappear when the container is removed.

For a real model task, provide a reachable endpoint and allow the necessary network connections. A host service listening only on the host's loopback interface is separate from the container's own loopback interface. See [Local models](llama-cpp.md) and [Providers](providers.md). Credentials passed as environment variables can be visible to child processes.

## Managed sandboxes

For Docker Sandboxes or OpenShell, use an environment that can run your own source build. Install from the [repository](../../../README.md) inside the sandbox or use a compatible locally built image. Confirm `pignull --version` or run the built entry point with Node before transferring a project. Copy remote project files deliberately and review changes before copying them back.

A provider proxy can receive request data. Review its settings before giving it prompts or project context. The [Claude subscription route](subscriptions.md#claude-pro-or-max) launches a signed-in `claude` process where the agent runs. An API-key proxy cannot supply that native client. Avoid mounting a host credential directory into a sandbox intended to keep credentials separate.

## Delegate selected tools

An [extension](extensions.md) can route selected operations to a separate environment. Review the handling of file tools, interactive `!` commands, model-requested shell commands and extension-defined tools individually. Restrict the environment passed to child processes and the paths shared with the remote workspace. If you need isolation for the extension itself, run the entire CLI inside the isolated environment.
