#!/usr/bin/env bash
# One-line installer for cc-kiro:
#   curl -fsSL https://raw.githubusercontent.com/JoeSun-421/cc-kiro/main/install.sh | bash
set -euo pipefail

REPO="${CC_KIRO_REPO:-https://github.com/JoeSun-421/cc-kiro.git}"
CODE_DIR="${CC_KIRO_DIR:-$HOME/.local/share/cc-kiro}"
DATA_DIR="${CC_ADAPT_HOME:-$HOME/cc_adapt}"
BIN_DIR="$HOME/.local/bin"

say() { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }

command -v git >/dev/null || { warn "git is required"; exit 1; }
command -v node >/dev/null || { warn "Node.js 18+ is required (https://nodejs.org)"; exit 1; }
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 18 ] || { warn "Node.js 18+ is required, found $(node -v)"; exit 1; }

if [ -d "$CODE_DIR/.git" ]; then
  say "Updating $CODE_DIR"
  git -C "$CODE_DIR" pull --ff-only --quiet
else
  say "Cloning into $CODE_DIR"
  mkdir -p "$(dirname "$CODE_DIR")"
  git clone --depth 1 --quiet "$REPO" "$CODE_DIR"
fi
chmod +x "$CODE_DIR/bin/cc-kiro"

mkdir -p "$BIN_DIR" "$DATA_DIR"
ln -sf "$CODE_DIR/bin/cc-kiro" "$BIN_DIR/cc-kiro"
say "Linked $BIN_DIR/cc-kiro"

if [ ! -f "$DATA_DIR/accounts.json" ]; then
  umask 077
  printf '{\n  "accounts": [\n    { "id": "default", "label": "kiro-cli login", "type": "login" }\n  ]\n}\n' > "$DATA_DIR/accounts.json"
  chmod 600 "$DATA_DIR/accounts.json"
  say "Created $DATA_DIR/accounts.json (uses your kiro-cli login)"
fi

command -v kiro-cli >/dev/null || [ -x "$BIN_DIR/kiro-cli" ] \
  || warn "kiro-cli not found: install it from https://kiro.dev, then run: kiro-cli login"
command -v claude >/dev/null || [ -x "$BIN_DIR/claude" ] \
  || warn "Claude Code not found: npm i -g @anthropic-ai/claude-code"
case ":$PATH:" in *":$BIN_DIR:"*) ;; *) warn "Add $BIN_DIR to your PATH, e.g.: echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zshrc" ;; esac

say "Done. Run: cc-kiro"
