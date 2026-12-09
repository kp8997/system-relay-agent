# Plan 46: speech-to-text for voice input (relay-speech).
#
# whisper.cpp's HTTP server with the multilingual "small" model (8-bit). It listens on a Unix
# socket in a volume shared with the relay and runs with no network at all.
# Built natively on the VM (Arm64 Ampere), so GGML_NATIVE picks NEON + dot-product kernels.

FROM debian:bookworm-slim AS build

ARG WHISPER_CPP_VERSION=v1.9.6
ARG WHISPER_MODEL=ggml-small-q8_0.bin
ARG WHISPER_MODEL_SHA256=49c8fb02b65e6049d5fa6c04f81f53b867b5ec9540406812c643f177317f779f

RUN apt-get update \
  && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates curl \
  && rm -rf /var/lib/apt/lists/*

RUN git clone --depth 1 --branch "${WHISPER_CPP_VERSION}" https://github.com/ggml-org/whisper.cpp /src

WORKDIR /src
RUN cmake -B build \
    -DCMAKE_BUILD_TYPE=Release \
    -DBUILD_SHARED_LIBS=OFF \
    -DWHISPER_BUILD_TESTS=OFF \
    -DWHISPER_BUILD_EXAMPLES=ON \
    -DWHISPER_SDL2=OFF \
    -DWHISPER_CURL=OFF \
    -DGGML_NATIVE=ON \
  && cmake --build build -j"$(nproc)" --target whisper-server

RUN curl -fsSL --retry 3 -o "/${WHISPER_MODEL}" \
    "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${WHISPER_MODEL}" \
  && echo "${WHISPER_MODEL_SHA256}  /${WHISPER_MODEL}" | sha256sum -c -

FROM debian:bookworm-slim

ARG AGENT_UID=1001
ARG AGENT_GID=1001
ARG WHISPER_MODEL=ggml-small-q8_0.bin

RUN apt-get update \
  && apt-get install -y --no-install-recommends libgomp1 \
  && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid "${AGENT_GID}" relay-speech \
  && useradd --uid "${AGENT_UID}" --gid "${AGENT_GID}" --no-create-home --shell /usr/sbin/nologin relay-speech \
  && mkdir -p /run/relay-speech /models \
  && chown "${AGENT_UID}:${AGENT_GID}" /run/relay-speech

COPY --from=build /src/build/bin/whisper-server /usr/local/bin/whisper-server
COPY --from=build "/${WHISPER_MODEL}" /models/model.bin
COPY docker/speech-entrypoint.sh /usr/local/bin/speech-entrypoint.sh

USER relay-speech
ENV SPEECH_THREADS=3

ENTRYPOINT ["/bin/sh", "/usr/local/bin/speech-entrypoint.sh"]
