# {{TITLE}} dedicated server, {{TARGET}} build {{VERSION}}. The build context is this published server folder
# (native modules already inside for {{TARGET}}), so nothing is installed or compiled here:
#
#   docker build -t {{SERVICE}}:{{VERSION}} .
#   docker run -d --name {{SERVICE}} --network host --stop-timeout 30 -v {{SERVICE}}-data:/data \
#     --env-file /etc/{{SERVICE}}/{{SERVICE}}.env \
#     -e VAST_PUBLIC_IP=203.0.113.10 -e VAST_ALLOWED_ORIGINS=https://play.example.com {{SERVICE}}:{{VERSION}}
#
# The env file holds VAST_AUTH_KEY (the account backend's GAME_SERVER_KEY). It is a secret: pass it at run time with
# --env-file or an orchestrator secret, never with ENV or ARG here, where it would be baked into the image.
# Use host networking on Linux: publishing a UDP range with -p starts one proxy per port. See docs/deploy-linux.md.
FROM {{NODE_IMAGE}}

# NODE_ENV=production makes the server refuse to start without sign-in (VAST_AUTH_ISSUER).
ENV NODE_ENV=production \
    VAST_AUTH_ISSUER={{AUTH_ISSUER}} \
    VAST_PORT=7777 \
    VAST_ICE_PORT_RANGE=40000-42999 \
    VAST_HEAP_MB=4096 \
    VAST_DATA=/data

WORKDIR /srv/{{SERVICE}}
COPY --chown=node:node . .
# The world save (vast_save.db and its backups) lives in a volume, so it outlives the container: mount one with
# -v {{SERVICE}}-data:/data.
RUN mkdir -p /data && chown node:node /data
VOLUME ["/data"]
USER node

# Signaling and GET /status over HTTP(S); WebRTC data over UDP (VAST_ICE_PORT_RANGE).
EXPOSE 7777/tcp
EXPOSE 40000-42999/udp

# Plain HTTP only: with --tls-cert the check needs https and the certificate's host name instead.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.VAST_PORT || 7777) + '/status').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

# The server shuts down gracefully on SIGTERM; give it longer than --shutdown-timeout (docker stop -t 30).
STOPSIGNAL SIGTERM

# Run through sh so a lost executable bit (a build folder copied from Windows) does not matter; the script execs node.
ENTRYPOINT ["/bin/sh", "./start-server.sh"]
