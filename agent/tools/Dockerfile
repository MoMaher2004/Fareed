FROM python:3.11-slim

RUN useradd -m sandboxuser \
    && mkdir -p /home/sandboxuser/.local \
    && chown -R sandboxuser:sandboxuser /home/sandboxuser/.local

WORKDIR /sandbox

COPY worker.py /sandbox/worker.py

RUN chmod 555 /sandbox/worker.py

# Persistent Python user packages
ENV PYTHONUSERBASE=/home/sandboxuser/.local \
    PIP_CACHE_DIR=/home/sandboxuser/.local/pip-cache \
    PATH="/home/sandboxuser/.local/bin:${PATH}" \
    PYTHONDONTWRITEBYTECODE=1

USER sandboxuser

CMD ["python3", "-u", "/sandbox/worker.py"]