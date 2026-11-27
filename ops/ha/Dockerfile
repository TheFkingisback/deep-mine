FROM postgres:16-alpine@sha256:20edbde7749f822887a1a022ad526fde0a47d6b2be9a8364433605cf65099416
RUN apk add --no-cache python3 py3-pip py3-psycopg2 \
    && python3 -m venv --system-site-packages /opt/patroni \
    && /opt/patroni/bin/pip install --no-cache-dir 'patroni[etcd3]==4.1.5'
COPY patroni.yml /etc/deep-mine/patroni.yml
USER postgres
ENTRYPOINT ["/opt/patroni/bin/patroni", "/etc/deep-mine"]
