# What an agent's sandbox contains, in local Docker and at E2B. With Docker, the sandbox's proxy runs
# from the same image. At E2B it runs beside the runner, and the relay connects the sandbox with it.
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

# OpenCode (MIT) runs open-weight models. Its usual package brings four copies of a large program, so
# only the one that works on every x64 processor is installed. Its settings are written for each run.
RUN npm install --global --no-fund --no-audit @opencode/cli-linux-x64-baseline@2.6.7 \
  && ln -s /usr/local/lib/node_modules/@opencode/cli-linux-x64-baseline/bin/opencode /usr/local/bin/opencode \
  && opencode --version \
  && mkdir /etc/opencode && chown node:node /etc/opencode

COPY proxy.mjs spending.mjs addresses.mjs /
COPY providers /providers/
COPY opencode /opt/buildmoot-opencode/
COPY relay /opt/buildmoot-relay/
# E2B does not give the settings above to programs, so the relay does.
RUN cd /opt/buildmoot-relay && npm install --no-package-lock --no-fund --no-audit \
  && node -p "JSON.stringify(process.env)" > env.json \
  && chown -R root:root . && chmod -R go-w .
RUN mkdir /work && chown node:node /work
USER node
WORKDIR /work
CMD ["sleep", "infinity"]
