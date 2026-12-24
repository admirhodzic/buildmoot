# What an agent's sandbox contains. The sandbox's proxy runs from the same image.
FROM node:22-bookworm-slim
RUN apt-get update \
  && apt-get install --yes --no-install-recommends ca-certificates git python3 ripgrep \
  && rm -rf /var/lib/apt/lists/*

# Claude is a separate product under Anthropic's commercial terms, so it is installed here and is not
# a dependency of this repository. npm treats the Claude program as optional and can skip it without
# an error, so it is installed by name and run once.
RUN npm install --global --no-fund --no-audit \
  @agentclientprotocol/claude-agent-acp@0.119.2 \
  @anthropic-ai/claude-agent-sdk-linux-x64@0.3.355
ENV CLAUDE_CODE_EXECUTABLE=/usr/local/lib/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude
RUN "$CLAUDE_CODE_EXECUTABLE" --version

COPY proxy.mjs spending.mjs /
RUN mkdir /work && chown node:node /work
USER node
WORKDIR /work
CMD ["sleep", "infinity"]
