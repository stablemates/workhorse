ARG BASE_IMAGE=node:24-alpine@sha256:06d7adf3e0ef61a13f1d28682726366f97a15aa1888c934d3ecec86c33918b53
FROM ${BASE_IMAGE}

USER root
RUN mkdir -p /app/dist \
    && ln -s /opt/workhorse-demo/node_modules /app/node_modules
COPY --chmod=755 typescript/core/test/fixtures/kubernetes-smoke/workhorse /usr/local/bin/workhorse
COPY --chown=node:node typescript/core/test/fixtures/kubernetes-smoke/worker.mjs /app/dist/workhorse.worker.js
COPY --chown=node:node typescript/core/test/fixtures/kubernetes-smoke/client.mjs /app/client.mjs

WORKDIR /app
USER node
