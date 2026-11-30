import { HEADER, safe } from './util.js';
import type { GenInput } from './index.js';
import { TLS_DIR } from './postfix.js';

/**
 * nginx vhost for the interface (and the MTA-STS policies, also served by Meelu) when nginx
 * owns ports 80 and 443. Port 80 only forwards Let's Encrypt HTTP-01 challenges to Meelu and
 * redirects the rest to HTTPS. The certificate is Meelu's own, renewed by Meelu, which then
 * reloads nginx through meelu-agent.
 */
export function nginxVhost(i: GenInput): string {
  const p = i.proxy!;
  const host = safe(i.hostname, 'hostname');
  const names = [...new Set([p.uiHostname, ...p.mtaStsHosts])].map((n) => safe(n, 'nom du vhost')).join(' ');
  const port = Number.isInteger(p.upstreamPort) ? p.upstreamPort : 8443;
  const acme = p.acmePort && Number.isInteger(p.acmePort)
    ? `    location /.well-known/acme-challenge/ {
        proxy_pass http://127.0.0.1:${p.acmePort};
        proxy_set_header Host $host;
    }
`
    : '';
  return `${HEADER}
server {
    listen 80;
    listen [::]:80;
    server_name ${names};
${acme}    location / {
        return 301 https://$host$request_uri;
    }
}

server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name ${names};

    ssl_certificate ${TLS_DIR}/${host}/fullchain.pem;
    ssl_certificate_key ${TLS_DIR}/${host}/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_prefer_server_ciphers off;
    ssl_session_cache shared:meelu:10m;

    client_max_body_size 1m;
    server_tokens off;

    location / {
        proxy_pass http://127.0.0.1:${port};
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_read_timeout 180s;
    }
}
`;
}
