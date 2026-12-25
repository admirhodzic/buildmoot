# What an agent's sandbox contains. The sandbox's proxy runs from the same image.
FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git python3 ripgrep \
    php-cli php-curl php-mbstring php-sqlite3 \
    python3-pip python3-docx python3-openpyxl python3-reportlab poppler-utils \
  && rm -rf /var/lib/apt/lists/*
# The whole sandbox belongs to one run, so agents may install packages next to those of the system.
ENV PIP_BREAK_SYSTEM_PACKAGES=1
RUN pip install --no-cache-dir python-pptx==1.0.2

# Claude is a separate product under Anthropic's commercial terms, so it is installed here and is not
# a dependency of this repository. npm treats the Claude program as optional and can skip it without
# an error, so it is installed by name and run once.
RUN npm install --global --no-fund --no-audit \
  @agentclientprotocol/claude-agent-acp@0.119.2 \
  @anthropic-ai/claude-agent-sdk-linux-x64@0.3.355
ENV CLAUDE_CODE_EXECUTABLE=/usr/local/lib/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude
RUN "$CLAUDE_CODE_EXECUTABLE" --version

# Codex and its adapter are open source (Apache-2.0), but they are not a dependency either.
RUN npm install --global --no-fund --no-audit \
  @openai/codex@0.180.0 \
  @agentclientprotocol/codex-acp@2.18.0
ENV CODEX_PATH=/usr/local/bin/codex NO_BROWSER=1
RUN codex --version

COPY proxy.mjs spending.mjs /
COPY providers /providers/
RUN mkdir /work && chown node:node /work
USER node
WORKDIR /work
CMD ["sleep", "infinity"]
