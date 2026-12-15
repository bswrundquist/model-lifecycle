
# Test-only final stage, appended in the temporary staging directory. Never
# published. The preceding runtime stage keeps its production startup guards.
FROM runtime AS acceptance
USER root
ENV NODE_ENV=test PLAYWRIGHT_BROWSERS_PATH=/opt/browsers
RUN ./node_modules/.bin/playwright install --with-deps --only-shell chromium && \
    rm -rf /var/lib/apt/lists/* && mkdir -p /opt/app/test-results && \
    chown node:node /opt/app/test-results && chmod -R a+rX /opt/browsers
USER node
