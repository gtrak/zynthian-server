# Hardware-independent Zynthian WebUI simulator image.
# Build from the repository root:
#   docker build -f ops/integration/simulator/Dockerfile -t zynthian-webui-sim:local .
FROM python:3.13-slim

WORKDIR /app
COPY ops/integration/simulator/server.py /app/server.py
COPY public /app/public

ENV SIM_PORT=8099
ENV SIM_PUBLIC=/app/public

EXPOSE 8099

HEALTHCHECK --interval=2s --timeout=2s --start-period=2s --retries=15 \
  CMD python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8099/api/health', timeout=1)"

CMD ["python3", "/app/server.py"]
