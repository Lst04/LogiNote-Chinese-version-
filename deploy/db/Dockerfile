# syntax=docker/dockerfile:1
# PostgreSQL 18 + pgvector image with init scripts baked in (no bind mounts).
FROM pgvector/pgvector:pg18
COPY init/ /docker-entrypoint-initdb.d/
RUN chmod +x /docker-entrypoint-initdb.d/*.sh
