FROM python:3.13-slim

WORKDIR /app

# Install dependencies: pinned with hashes, generated from uv.lock
COPY requirements.txt .
RUN pip install --no-cache-dir --require-hashes -r requirements.txt

# Copy app files (.dockerignore keeps out tests, data etc.)
COPY *.py ./
COPY static/ static/
COPY templates/ templates/

# Data directory: holds the SQLite database and legacy migration sources
RUN mkdir -p data

# Container-friendly runtime defaults (waitress instead of the development
# server, fixed port). The SQLite path defaults to /app/data/konzertplaner.db
# via db.py; override DATABASE_URL to point at PostgreSQL instead.
ENV KP_DEBUG=0 \
    PORT=5000 \
    PYTHONUNBUFFERED=1

# Create non-root user and set ownership
RUN useradd -m appuser && chown -R appuser:appuser /app

EXPOSE 5000

USER appuser

# /api/auth/status is public. http.client ignores proxy variables.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
    CMD ["python", "-c", "import http.client, os, sys; c = http.client.HTTPConnection('127.0.0.1', int(os.environ.get('PORT', '5000')), timeout=4); c.request('GET', '/api/auth/status'); sys.exit(c.getresponse().status != 200)"]

ENTRYPOINT ["python", "main.py"]
