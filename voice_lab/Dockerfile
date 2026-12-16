FROM python:3.11-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends \
        ffmpeg sox libsox-fmt-all libsndfile1 util-linux libgomp1 git \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /lab
COPY *requirements*.txt /opt/voice/
RUN python -m pip install --no-cache-dir torch==2.8.0 torchaudio==2.8.0 \
        --index-url https://download.pytorch.org/whl/cu128 \
    && python -m pip install --no-cache-dir \
        -r /opt/voice/training-requirements-f5.txt \
        -r /opt/voice/training-requirements-qwen.txt \
        -r /opt/voice/inference-requirements.txt \
    && python -m pip check
