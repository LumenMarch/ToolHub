# syntax=docker/dockerfile:1


FROM oven/bun:1 AS frontend
ARG GIT_COMMIT=""
ARG VITE_BASE_PATH="/"
ENV VITE_BUILD_COMMIT=${GIT_COMMIT}
ENV VITE_BASE_PATH=${VITE_BASE_PATH}
WORKDIR /build/frontend
COPY frontend/package.json frontend/bun.lock ./
RUN bun install --frozen-lockfile
COPY frontend/ ./
RUN bun run build

FROM ghcr.io/astral-sh/uv:python3.13-bookworm-slim AS runtime
ENV PYTHONUNBUFFERED=1 \
    UV_COMPILE_BYTECODE=1 \
    UV_LINK_MODE=copy \
    UV_HTTP_TIMEOUT=180
# fonts-wqy-microhei：服务端二维码文本标签；libreoffice-*：格式转换工具
RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        fonts-wqy-microhei \
        pandoc \
        libreoffice-writer \
        libreoffice-calc \
        libreoffice-impress \
        python3-uno \
        python3-pip \
        ocrmypdf \
        tesseract-ocr-chi-sim \
    && rm -rf /var/lib/apt/lists/* \
    && /usr/bin/python3 -m pip install --no-cache-dir --break-system-packages --no-warn-script-location unoserver==3.7
WORKDIR /app/backend
COPY backend/pyproject.toml backend/uv.lock ./
RUN uv sync --frozen --no-dev
COPY backend/ ./
COPY --from=frontend /build/frontend/dist /app/frontend/dist
COPY docker/api-entrypoint.sh /usr/local/bin/api-entrypoint.sh
RUN chmod +x /usr/local/bin/api-entrypoint.sh
ENV PATH="/app/backend/.venv/bin:${PATH}"
EXPOSE 8000
ENTRYPOINT ["/usr/local/bin/api-entrypoint.sh"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
