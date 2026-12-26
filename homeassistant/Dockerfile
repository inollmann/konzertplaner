FROM python:3.13-slim

# Home Assistant add-on metadata (BUILD_ARCH / BUILD_VERSION are supplied by the
# Supervisor at build time).
ARG BUILD_ARCH
ARG BUILD_VERSION
LABEL \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.type="app" \
    io.hass.arch="${BUILD_ARCH}"

# Tag or branch of the upstream repository to build from. Empty = the tag of
# this version, v${BUILD_VERSION}. Override with `--build-arg KP_REF=<ref>`.
ARG KP_REF=

ENV LANG=C.UTF-8 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1

# git: to clone the app source (the add-on build context is only this folder).
# jq: to read the add-on options in run.sh.
RUN apt-get update \
    && apt-get install -y --no-install-recommends git jq \
    && rm -rf /var/lib/apt/lists/*

# The Home Assistant add-on build context is this folder only, so the
# application source is fetched from GitHub at build time. The .git directory
# is not needed at runtime and removed afterwards.
#
# The Supervisor may see a new version in config.yaml before the GitHub workflow
# has created its tag, hence the retries (about 3 minutes). There is no fallback
# to another ref: the image must contain the version it claims.
WORKDIR /app
RUN set -eu; \
    if [ -z "${KP_REF}" ] && [ -z "${BUILD_VERSION}" ]; then \
        echo "ERROR: neither BUILD_VERSION nor KP_REF is set, nothing to build." >&2; \
        exit 1; \
    fi; \
    ref="${KP_REF:-v${BUILD_VERSION}}"; \
    tries=12; \
    until git clone --depth 1 --branch "$ref" \
            https://github.com/inollmann/konzertplaner.git .; do \
        tries=$((tries - 1)); \
        if [ "$tries" -le 0 ]; then \
            echo "ERROR: cannot fetch '$ref' from GitHub. Either the release tag" \
                "does not exist (yet) or GitHub is unreachable. Try again later" \
                "or set KP_REF to an existing tag or branch." >&2; \
            exit 1; \
        fi; \
        echo "'$ref' is not available yet, retrying in 15 seconds ($tries left) ..."; \
        sleep 15; \
    done; \
    rm -rf .git

RUN pip install --no-cache-dir --require-hashes -r requirements.txt

COPY run.sh /run.sh
RUN chmod a+x /run.sh

CMD [ "/run.sh" ]
