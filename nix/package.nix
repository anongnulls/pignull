{
  autoPatchelfHook,
  callPackages,
  fd,
  importNpmLock,
  lib,
  libxcb,
  makeWrapper,
  nodejs_22,
  ripgrep,
  source,
  stdenv,
  wl-clipboard,
  xclip,
}:

let
  nodejs =
    assert lib.assertMsg (lib.versionAtLeast nodejs_22.version "22.24.0")
      "pignull requires Node.js 22.24.0 or a newer 22.x release";
    nodejs_22;
  # Use the same Node release for node-gyp and headers as for the runtime.
  npmConfigHook = importNpmLock.npmConfigHook.override {
    callPackages = path: args: callPackages path (args // { inherit nodejs; });
  };
  packageJson = lib.importJSON (source + "/packages/coding-agent/package.json");
  # Install only the coding agent's pinned runtime dependency tree.
  installLock = source + "/packages/coding-agent/install-lock";

  workspacePackages = stdenv.mkDerivation {
    pname = "pignull-workspace-packages";
    inherit (packageJson) version;
    src = source;

    npmDeps = importNpmLock { npmRoot = source; };
    npmRebuildFlags = [ "--ignore-scripts" ];

    nativeBuildInputs = [
      nodejs
      npmConfigHook
    ];

    # stdenv supplies the host compiler and Darwin SDK. Linux also needs XCB headers.
    buildInputs = lib.optionals stdenv.hostPlatform.isLinux [ libxcb ];

    buildPhase = ''
      runHook preBuild
      CC=cc npm run build:offline
      runHook postBuild
    '';

    installPhase = ''
      runHook preInstall

      pack_package() {
        local package_dir="$1"
        local output_name="$2"
        local tarball

        tarball="$(cd "$package_dir" && npm pack --ignore-scripts --silent --pack-destination "$TMPDIR")"
        mv "$TMPDIR/$tarball" "$out/$output_name.tgz"
      }

      mkdir -p "$out"
      pack_package packages/telemetry telemetry
      pack_package packages/schema schema
      pack_package packages/ai ai
      pack_package packages/tui tui
      pack_package packages/agent agent
      pack_package packages/codemode codemode
      pack_package packages/mcp mcp
      pack_package packages/coding-agent coding-agent

      runHook postInstall
    '';
  };

  npmDeps = importNpmLock {
    npmRoot = installLock;
    # The install lock points internal packages at registry releases. Replace
    # them with the packages built from this checkout.
    packageSourceOverrides = {
      "node_modules/@earendil-works/pi-agent-core" = workspacePackages + "/agent.tgz";
      "node_modules/@earendil-works/pi-ai" = workspacePackages + "/ai.tgz";
      "node_modules/@earendil-works/pi-codemode" = workspacePackages + "/codemode.tgz";
      "node_modules/@earendil-works/pi-coding-agent" = workspacePackages + "/coding-agent.tgz";
      "node_modules/@earendil-works/pi-mcp" = workspacePackages + "/mcp.tgz";
      "node_modules/@earendil-works/pi-schema" = workspacePackages + "/schema.tgz";
      "node_modules/@earendil-works/pi-telemetry" = workspacePackages + "/telemetry.tgz";
      "node_modules/@earendil-works/pi-tui" = workspacePackages + "/tui.tgz";
    };
  };
in
stdenv.mkDerivation {
  pname = "pignull";
  inherit (packageJson) version;
  src = installLock;
  inherit npmDeps;

  npmRebuildFlags = [ "--ignore-scripts" ];

  nativeBuildInputs = [
    nodejs
    npmConfigHook
    makeWrapper
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ];

  buildInputs = [ nodejs ] ++ lib.optionals stdenv.hostPlatform.isLinux [
    stdenv.cc.cc.lib
    libxcb
  ];

  dontBuild = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall

    mkdir -p "$out/lib/pignull" "$out/bin"
    cp -R . "$out/lib/pignull"

    # Append Node for npm installs so interactive shells keep the user's node/npm.
    # fd, ripgrep and the clipboard tools are pignull dependencies and take precedence.
    makeWrapper ${nodejs}/bin/node "$out/bin/pignull" \
      --add-flags "$out/lib/pignull/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" \
      --suffix PATH : ${lib.makeBinPath [ nodejs ]} \
      --prefix PATH : ${
        lib.makeBinPath (
          [
            fd
            ripgrep
          ]
          ++ lib.optionals stdenv.hostPlatform.isLinux [
            wl-clipboard
            xclip
          ]
        )
      }

    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    test "$("$out/bin/pignull" --version)" = "${packageJson.version}"
    # Check the packaged helper after fixups, including its dynamic dependencies.
    ${nodejs}/bin/node "$out/lib/pignull/node_modules/@earendil-works/pi-tui/native/build.mjs" --check
    ${nodejs}/bin/node -e \
      "require('$out/lib/pignull/node_modules/@silvia-odwyer/photon-node')"
    runHook postInstallCheck
  '';

  meta = {
    description = packageJson.description;
    homepage = "https://github.com/tenignull/pignull";
    license = lib.licenses.mit;
    mainProgram = "pignull";
    platforms = [
      "aarch64-darwin"
      "aarch64-linux"
      "x86_64-darwin"
      "x86_64-linux"
    ];
    sourceProvenance = with lib.sourceTypes; [
      fromSource
      binaryBytecode # Photon and QuickJS WebAssembly dependencies
    ];
  };
}
