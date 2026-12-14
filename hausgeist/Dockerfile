ARG BUILD_FROM
FROM ${BUILD_FROM}

# icu-data-full: ohne fehlen Alpine alle Sprachen außer Englisch (Datum „12/1/2026“, Wochentag NaN)
# chromium: echter Browser für den Shop-Browser (Katrina, mit Sentinel)
RUN apk add --no-cache nodejs npm libstdc++ libgcc tzdata icu-data-full vips-tools chromium nss freetype harfbuzz ttf-freefont
ARG BUILD_VERSION=dev
ENV TZ=Europe/Berlin HAUSGEIST_VERSION=$BUILD_VERSION

WORKDIR /app
COPY app/package.json app/package-lock.json ./
# --ignore-scripts: ssh2/cpu-features würden sonst C++ unter ARM-Emulation kompilieren (sehr langsam); SSH läuft auch ohne
RUN npm ci --ignore-scripts

COPY app/tsconfig.json ./
COPY app/src ./src
RUN npx tsc -p tsconfig.json && npm prune --omit=dev

CMD ["node", "/app/dist/index.js"]
