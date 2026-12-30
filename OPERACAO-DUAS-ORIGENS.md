# Deep Mine nas duas origens

## Imagens de produção

Na raiz da revisão a publicar, construa uma vez na EDU cada imagem alterada. Para as demais, use os IDs já validados da revisão correspondente. Transfira as mesmas imagens testadas às duas origens com `docker save` e `docker load` e confira os IDs após a carga.

```sh
export DOCKER_BUILDKIT=1
docker buildx build --load -f server/Dockerfile -t deep-mine:release .
docker buildx build --load -t deep-mine-site:release - < ops/production/Dockerfile.site
docker buildx build --load -t deep-mine-balancer:release - < ops/production/Dockerfile.balancer
docker buildx build --load -t deep-mine-connector:release - < ops/production/Dockerfile.connector
export GAME_IMAGE=$(docker image inspect -f '{{.Id}}' deep-mine:release)
export SITE_IMAGE=$(docker image inspect -f '{{.Id}}' deep-mine-site:release)
export BALANCER_IMAGE=$(docker image inspect -f '{{.Id}}' deep-mine-balancer:release)
export CONNECTOR_IMAGE=$(docker image inspect -f '{{.Id}}' deep-mine-connector:release)
ops/production/test-images.sh
```

O conector exige `CONNECTOR_IMAGE` local. O build verifica no executável as versões de `github.com/gobwas/ws` (v1.6.0, GO-2026-7150) e `otlptrace` (v1.48.0, CVE-2026-162188). Para atualizar apenas o túnel, preserve o ID anterior e o `edge.yml` para reversão. Com a outra origem saudável, atualize `CONNECTOR_IMAGE` no `.env` e aplique `docker compose -f compose.yml -f edge.yml --profile edge up -d --no-deps --wait connector`. Comece na FKB1. Confirme conexões ativas no túnel, o `/ready` local na porta 19003 com o Host do jogo e o `/ready` público antes de repetir na FKB2. Em caso de falha, restaure a configuração anterior, reaplique o conector e interrompa a sequência.

Na origem, execute também `SITE_CONFIG=/srv/deep-mine-production/site.conf ops/production/test-images.sh` com acesso de leitura ao arquivo. Sem essa variável, o teste usa o modelo do repositório preenchido para a FKB1. A verificação com `nginx -t` aceita o endereço VPN dentro da rede isolada do contêiner de teste, sem ocupar a porta do serviço ativo.

Grave no `.env` de `/srv/deep-mine-production` os IDs locais das imagens a atualizar antes de ativar o novo `edge.yml`. Preserve as demais variáveis, o Compose comercial e os arquivos de conexão. Para atualizar jogo e site, aplique `docker compose -f compose.yml -f edge.yml up -d --no-deps --wait game site` nesse diretório.

O HAProxy inicia com UID 99 e GID 65532. Na primeira atualização, preserve as rotas locais de `haproxy.cfg` e retire as diretivas globais `user haproxy` e `group haproxy`. Aplique ao frontend `tunnel` as regras `http-after-response` desta revisão. Elas limitam o CORS ao domínio do jogo e complementam a política de conteúdo do cliente. Prepare o diretório de sockets com `install -d -o 99 -g 65532 -m 0750 bridge`. Valide o arquivo efetivo passando `BALANCER_CONFIG=/srv/deep-mine-production/haproxy.cfg` ao teste de imagens. O teste usa uma ponte de sockets temporária e rede isolada.

Com a outra origem saudável, drene o conector local e retire os contêineres antigos do balanceador, inclusive cópias renomeadas com reinício automático. Atualize `BALANCER_IMAGE` e aplique `docker compose -f compose.yml -f edge.yml --profile edge up -d --no-deps --wait balancer`. Confira `/ready` com o cabeçalho `Host: deep-mine.pontes.uk` no endereço VPN da origem, porta 19003, e pelo socket `bridge/game.sock` antes de reativar o conector. Valide a prontidão pública antes de avançar à próxima origem.

## Validação de movimento durante a atualização

O comando `move` aceita a posição atual ou um passo ortogonal para um bloco destruído na mesma sala. A gravidade envia um passo por vez. As ações `go_surface` e `descend` continuam responsáveis pelo uso da corda.

Em uma instalação com o esquema anterior, a nova aplicação ignora a versão antiga de `dm_try_move` e valida o passo na transação normal da sala. Até as duas origens executarem a nova aplicação, uma origem antiga ainda pode aceitar movimentos inválidos. Reverter para o binário anterior reabre essa falha.

Para ativar a otimização SQL, use `node scripts/migrate.mjs` da imagem validada com a credencial de migração da aplicação no escritor ativo, em coordenação com Sentinel-Infrastructure. A migração instala `dm_can_step` e substitui `dm_try_move` na mesma transação. A presença de `dm_can_step` habilita o caminho rápido automaticamente. Preserve essa atomicidade em restaurações e atualizações. A conta de execução do jogo continua sem permissões de DDL.

## Produção em 27/11/2026

O jogo atende pela **FKB1 e pela FKB2**. O primário do PostgreSQL está na FKB1. A FKB2 mantém a réplica física `fkb2_production`. Uma ação é confirmada depois de a réplica aplicá-la. Se o banco de uma das FKBs ficar indisponível, novas gravações aguardam a recuperação da réplica ou a promoção com recomposição da redundância.

As quatro tabelas do banco legado, incluindo as 13 contas, foram comparadas por conteúdo antes da virada. As senhas foram preservadas. A troca da chave de assinatura exige novo login para quem tinha uma sessão anterior. A FKB2 executa `deep-mine-backup.timer` a cada hora e conserva os dumps por 14 dias em `/var/backups/deep-mine-production`. Um dump dessas contas foi restaurado e conferido em outro PostgreSQL na FKB2, isolado da rede.

A entrada usa um Cloudflare Tunnel com um conector em cada FKB. Cada conector alcança o HAProxy da própria VPS por TCP na ponte Docker do projeto. O HAProxy confere o IP do conector e o hostname e distribui novas conexões entre as duas FKBs em round-robin. As sondas consultam `/ready` a cada dois segundos. O cabeçalho `X-Deep-Mine-Origin` identifica a origem que atendeu cada requisição.

Antes da retirada, uma partida aberta pela Edu retomou na FKB2 com o processo do jogo na Edu pausado. Para repetir o teste na produção atual, execute `node server/tests/production-smoke.mjs complete`. Ele abre uma sala de convidado pelo domínio público, confirma um movimento, reconecta e compara a sala, o jogador e o recibo. Também confere a origem das duas conexões.

Na retirada da Edu, os dois balanceadores deixaram de admitir novas conexões para ela. A operação verificou que o último jogador já havia saído, removeu a origem das configurações persistentes e recarregou um HAProxy por vez. O dump `deep-mine-20261127T150944Z.dump` foi restaurado em um PostgreSQL isolado na FKB2. As quatro tabelas legadas e as 13 contas conferiram.

Na Edu, o virtual host, a unidade de inicialização do jogo e a interface WireGuard `dmprod0` foram desabilitados. Os contêineres do Deep Mine ficaram parados com a política de reinício `no`. Os volumes foram preservados. As duas FKBs passaram a aceitar somente uma à outra na rede privada de produção do jogo. Com a Edu já desconectada, o teste abriu uma partida pelo domínio público na FKB2 e a retomou na FKB1. O servidor reconheceu o mesmo jogador e a mesma sala, aceitou o reenvio da última ação e confirmou o comando seguinte.

O diretório de produção nas duas FKBs é `/srv/deep-mine-production`. As composições e unidades de inicialização estão em `ops/production`. Estes comandos mostram os serviços locais e a origem de uma resposta pública.

```sh
cd /srv/deep-mine-production
docker compose -f compose.yml -f edge.yml ps
curl -si https://deep-mine.pontes.uk/ready
```

Na FKB1, a consulta abaixo deve mostrar `fkb2_production` em `streaming` e `sync`.

```sh
docker compose exec -T primary psql -U postgres -d deepmine -c \
  "select application_name, state, sync_state, pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn) as bytes_atras from pg_stat_replication"
```

## Preparação da troca automática em 27/11/2026

As duas origens públicas receberam a correção de desconexões PostgreSQL e o cliente com novas tentativas de reconexão. Cada origem saiu do balanceador antes da atualização e voltou após passar na sonda. As duas estavam sem jogadores conectados no momento da troca. Os arquivos antigos do navegador foram preservados para abas já abertas. Uma aba Chromium no domínio público perdeu apenas seu próprio WebSocket e retomou pela outra origem, da FKB2 para a FKB1, em 2,32 segundos. Permaneceram a sala, o jogador e a posição no jogo.

O ensaio local de perda de máquina usou o cliente do jogo, dois processos de jogo, bancos físicos PostgreSQL, dois proxies de escrita e três votos etcd. Um movimento foi confirmado pelo banco e o teste reteve seu recibo antes de interromper o nó. A aba reconheceu o mesmo recibo no retorno, conservou a revisão do mundo e confirmou uma ação nova. As medidas abaixo vão do início da interrupção até essa nova confirmação.

| Falha simulada | Terceira máquina com voto e dados | Terceira máquina apenas com voto |
| --- | ---: | ---: |
| Perda da FKB2 enquanto réplica | 2,65 s | 10,39 s |
| Perda da FKB1 enquanto primária | 28,57 s | 30,23 s |
| Perda da FKB2 depois de assumir como primária | 26,96 s | 29,86 s |

O ensaio também separou o antigo primário da maioria dos votos. Ele deixou de aceitar escrita e retornou como réplica síncrona. No modo de duas cópias, o teste perdeu a última FKB atualizada antes que a outra recebesse uma jogada. A réplica desatualizada recusou a promoção e a jogada reapareceu com o retorno do disco atualizado. Um visitante novo conseguiu entrar no jogo online depois da falha da primeira tentativa de conexão.

As duas VPSs já têm o grupo privado de preparação em `/srv/deep-mine-production/ha`. Os dois membros do etcd validaram um ao outro por TLS na malha WireGuard. Na FKB1, o firewall permite essas portas ao endereço privado da FKB2. O proxy do banco tem uma regra separada para seu endereço na ponte do jogo.

No novo grupo físico, a FKB1 é a primária e a FKB2 aparece em `streaming/sync`. As duas usam checksums, `wal_log_hints=on` e `synchronous_commit=remote_apply`. Os dois proxies privados alcançaram o mesmo primário a partir da rede do jogo. A unidade `deep-mine-ha.service` foi habilitada e iniciada nas duas VPSs.

O backup de produção `deep-mine-20261127T163948Z.dump` foi restaurado em um banco temporário do novo grupo e, separadamente, em um PostgreSQL sem rede na FKB2. As nove tabelas, incluindo as 13 contas, conferiram por conteúdo nas duas FKBs antes e depois da migração de esquema. Os bancos de teste foram removidos. O comprovante está em `ha/last-restore.json` nas duas VPSs.

A aplicação pública continua usando a FKB1 com a exigência da réplica na FKB2. Para ativar a troca automática ainda é necessário colocar o terceiro voto fora das duas FKBs, selecionar a política de cópias e virar a conexão pública. Os detalhes de instalação e os comandos do ensaio estão no [procedimento de failover](ops/ha/README.md).

## Ambiente privado usado nos ensaios anteriores

A bancada sintética foi desligada nas três VPSs após a retirada da Edu. As seções seguintes registram a configuração e os resultados desses ensaios.

A FKB1 e a FKB2 executam a mesma imagem de jogo e servem os mesmos arquivos estáticos no ambiente privado. Cada WebSocket pode entrar por qualquer origem preparada. O PostgreSQL primário serializa os comandos de uma sala pelo bloqueio da linha da sala. Cada operação grava blocos, itens, saldo e recibo na mesma transação. A transação também grava os eventos na tabela de entrega. Uma conexão separada publica os eventos em ordem pelo PostgreSQL e confirma sua remoção da fila. O cliente continua recebendo o recibo somente depois que a réplica aplicou a ação. Uma sessão que já recebeu uma revisão ignora sua repetição. Ao perder a conexão de notificações, a origem pede reconexão para reconstruir a tela.

A aba conserva uma credencial aleatória e uma fila ordenada de comandos em sessionStorage. O servidor guarda o hash da credencial e o último recibo. Há um comando em trânsito por jogador. Uma reconexão muda a geração da sessão e invalida comandos do socket antigo. Uma sessão autenticada também exige o token da mesma conta. A vaga fica reservada por até 24 horas desde o último comando ou sinal de presença. Sair da sala explicitamente libera a vaga. O modo offline usa o salvamento do navegador.

## Pacote e ensaio privado

Na raiz, instale as dependências com `npm ci` em `packages/shared`, `server` e `client`. Execute na ordem abaixo. O teste cria uma rede Docker isolada, bancos descartáveis, dois processos de jogo e dois navegadores. No Windows procura o Chrome instalado. Em outro sistema, defina `CHROME_PATH` para um Chromium disponível. Defina `GAME_TEST_IMAGE=deep-mine:ensaio` para incluir o teste de retorno à terceira origem com a imagem empacotada.

```sh
npm --prefix packages/shared run build
(cd server && npx prisma generate && npm run build)
npm --prefix client run build
docker build -f server/Dockerfile -t deep-mine:ensaio .
GAME_TEST_IMAGE=deep-mine:ensaio npm --prefix server run test:failover
```

Para medir o caminho privado real, execute `npm --prefix server run test:load -- 4 30000` na bancada, com `LOAD_TEST_URL` apontando para o WebSocket de teste e `LOAD_TEST_ORIGIN` igual à origem autorizada. O relatório mede o intervalo do envio ao recebimento do comando confirmado e informa os percentis em milissegundos. Aumente os clientes em máquinas de teste diferentes para respeitar o limite por IP de origem.

## Resultado do ensaio local de 27/11/2026

O ensaio usa a imagem empacotada. A tag local `deep-mine:lb-final` é reutilizada nas reconstruções. Os digests da versão entregue estão abaixo. Dois navegadores Chromium retomaram jogadores da mesma sala em origens distintas. O botão **SELL ALL** vendeu a unidade coletada. O proxy de teste reteve a resposta após a gravação e derrubou o processo. A segunda origem devolveu o mesmo recibo para o reenvio, com inventário vazio e saldo igual ao valor da venda.

Com o primário isolado, a prontidão passou a 503. Após a promoção e a recomposição da réplica síncrona, o teste comparou conta, jogador, sala, saldo e blocos. Um dump copiado para fora do contêiner foi restaurado em um novo PostgreSQL e conferido. Com as duas origens iniciais desligadas, uma terceira iniciou pela imagem Docker, retomou o jogador e drenou o WebSocket ao receber SIGTERM.

Na execução local com quatro clientes e 21 comandos confirmados, a mediana foi de 6 ms, o p95 foi de 14 ms e o p99 foi de 34 ms. A seção seguinte registra as medições entre as VPSs para o Deep Mine.

## Evidências nas VPSs em 27/11/2026

A imagem Linux amd64 tem configuração `sha256:96e71678c2123ba5474e9489eb0cf5884934548c883d518ad3979b6fd2b4d5d6` e índice OCI `sha256:4f4d6507ddd051cbd0f43624047a0839db19337192f709d9af8990d5b45d1d90`. O mesmo índice HTML e os assets do cliente foram servidos nas três origens privadas.

| Ensaio | Resultado observado |
| --- | --- |
| FKB1 e FKB2 com o jogo, a réplica e o túnel da Edu de teste parados | Duas instâncias Chromium abriram a mesma sala. Cadastro, login, escavação, coleta, venda e reenvio passaram. O servidor rejeitou comandos da conexão anterior após a retomada. |
| Queda da aplicação FKB1 e retorno da versão anterior do protocolo v1 | O WebSocket recebeu 1012. A FKB2 retomou a mesma sessão. A imagem anterior leu o esquema atualizado e devolveu o mesmo recibo. A versão atual voltou a passar na prontidão. |
| Rede Edu/FKB1, quatro jogadores por 30 s | O p95 do movimento confirmado caiu de 1.443 para 508 ms ao reduzir idas ao banco. O PostgreSQL continuou exigindo aplicação remota antes do recibo. |
| Rede FKB1/FKB2 antes da fila de eventos, quatro jogadores por 30 s | 140 movimentos confirmados. Mediana de 337 ms, p95 de 521 ms e p99 de 963 ms. A retomada autenticada levou 1.148 ms nesta execução. |
| Versão final nas duas FKBs, quatro jogadores por 30 s | 151 movimentos confirmados. Mediana de 256 ms, p95 de 518 ms, p99 de 874 ms. A retomada autenticada levou 435 ms. |
| Duas FKBs, 12 jogadores solo por 60 s com a Edu de teste isolada | Antes da correção, 377 movimentos e p95 de 1.862 ms. Na versão final, 839 movimentos, mediana de 357 ms, p95 de 615 ms e p99 de 834 ms. |
| Duas FKBs, 12 jogadores em três salas de quatro com a Edu de teste isolada | Antes da correção, o p95 foi de 2.471 ms em 45 s. Na versão final, 756 movimentos confirmados em 60 s, mediana de 440 ms, p95 de 795 ms e p99 de 1.222 ms. |
| Publicação da imagem em um ambiente descartável na VPS | O deploy preservou os arquivos do cliente antigo. Uma migração inválida deixou o serviço anterior saudável. Uma imagem que encerrava ao iniciar provocou o retorno automático à imagem saudável. |
| Promoção física da FKB2 para a Edu | A drenagem dos processos, o bloqueio do antigo escritor, a promoção e a recuperação da prontidão com uma réplica síncrona independente levaram 82,2 s. O jogador autenticou de novo com a mesma sala, inventário, saldo, blocos e recibo. |
| Duas entradas FKB fora de serviço ao mesmo tempo | FKB1 e FKB2 responderam 503 e a Edu respondeu 200. O teste de retomada e de uma nova escrita na Edu, incluindo reconexão e reenvio, terminou em 15,0 s depois da retirada das duas entradas. |
| Queda do processo do túnel privado | O systemd refez a conexão em 12,2 s. Ao retirar a única réplica elegível, prontidão e cadastro responderam 503. A recuperação da prontidão levou 8,2 s no teste entre duas VPSs. |
| Restauração externa da versão final | O dump sintético `synthetic-30013197fd06ca23.dump` foi restaurado em um PostgreSQL separado na estação de operação. Contagens e conteúdo das seis tabelas conferiram, incluindo a fila de eventos. |
| Banco e contas existentes | Na Edu, um dump protegido do banco público foi restaurado sem rede e migrado duas vezes. As 13 contas conferiram integralmente antes e depois. Somente as contas e partidas sintéticas foram usadas fora da Edu. |
| Entrada para a futura publicação | Certificados de origem específicos para o hostname, chave de cada máquina, índice e 18 assets atuais e anteriores conferidos por HTTPS nas três máquinas. Uma requisição direta com cabeçalho de IP forjado recebeu 403. |

Na verificação final, 14 conexões simultâneas alcançaram o banco privado pela FKB1. Após a interrupção forçada do túnel, a FKB1 suspendeu a admissão e voltou a aceitar jogadores em 8,7 s. As três origens terminaram com `/ready` em 200. As duas réplicas da Edu de teste estavam em streaming, no quórum de replicação e com zero bytes de atraso observado. A fila de eventos estava vazia. A Cloudflare continuou apontando o jogo exclusivamente para a Edu, com o balanceamento desligado. A imagem pública original respondeu 200 em `/` e `/api/health`.

O contrato das ações confirmadas é RPO zero enquanto sobreviver uma cópia que aplicou a transação. No teste de perda da resposta, a ação reenviada devolveu o recibo já gravado. No teste de pausa da aplicação do WAL, o cliente só recebeu a confirmação depois da retomada da réplica. Os percentis medem o percurso completo desde a bancada, por HTTPS e WebSocket privados. Na amostra de 12 jogadores em grupo, 5% das confirmações levaram cerca de 0,8 s ou mais. A capacidade acima dessa carga e a latência aceitável para os jogadores em produção ainda não foram estabelecidas.

No ensaio anterior à migração, o backup real validado ficou na Edu em `/var/backups/deep-mine/deep-mine-20261127T121528Z-TrTJcszn.dump`, com checksum e acesso reservado ao administrador. A restauração externa desse primeiro exercício usou dados sintéticos.

## Configuração da publicação

### Instalação privada com dados de teste

O diretório `ops/private` instala uma cópia independente do site, do jogo e do banco. Use Python com Paramiko e cryptography na estação de operação e Docker com Compose nos hosts. Exporte uma vez a imagem testada com a tag `deep-mine:lb-final` usando `docker save`. O instalador aceita o arquivo tar ou tar.gz, confere o hash no destino e verifica o identificador da imagem carregada. Mantenha o diretório de chaves do exercício fora do repositório.

```sh
python ops/private/stage.py --target "root@$ORIGIN" --known-hosts "$HOST_KEYS" \
  --identity "$SSH_KEY" --operator-dir "$EXERCISE_KEYS" --archive "$IMAGE_ARCHIVE"
```

Execute o preparo inicial nas origens do exercício com o mesmo arquivo e diretório de chaves. A réplica inicial roda no próprio host para permitir o ensaio isolado. Para compartilhar as partidas, conecte uma origem ao escritor escolhido. A chave dedicada ao transporte só pode conectar a porta de banco do exercício, a partir do IP da réplica. O script confere a identidade do cluster, configura a réplica física e direciona o jogo para o escritor. O primário passa a exigir confirmação de uma réplica em outra VPS. O banco e o HTTPS do exercício usam portas de loopback. A mudança de papel e a composição do grupo síncrono ficam registradas no diretório privado do host.

```sh
python ops/private/peer.py --writer "$WRITER" --writer-known-hosts "$WRITER_KEYS" \
  --peer "$PEER" --peer-known-hosts "$PEER_KEYS" --name "$REPLICA_NAME" --identity "$SSH_KEY"
```

Para testar via bancada, consulte a porta com `docker compose -f compose.yml port web 8443` no diretório privado de cada VPS. O preparo escolhe outra porta de loopback caso a primeira esteja ocupada e grava a escolha em `ports.env`. Encaminhe a porta retornada com SSH e validação da chave do host. Defina `DM_TEST_CA` como o arquivo `ca.pem` do exercício. O teste valida certificado, Host e SNI, integridade dos arquivos do site, login, sala, escavação, venda, reenvio e carga de quatro jogadores por 30 segundos. O modo navegador abre dois perfis Chromium isolados. Para exercitar o encerramento da primeira origem, defina também `DM_TEST_DRAIN_HOST`, `DM_TEST_KNOWN_HOSTS` e `DM_TEST_IDENTITY`. O teste religa o processo ao final.

```sh
DM_TEST_BROWSER=1 node server/tests/private-origins.mjs "$PORT_A" "$PORT_B"
```

Na instalação isolada de uma VPS, `bash test-readiness.sh` no diretório de operação interrompe apenas a réplica de teste, verifica a recusa de novos cadastros e mede a recuperação. Para verificar as contas existentes na Edu, `ops/private/verify-existing-backup.sh` produz um dump protegido e o restaura num PostgreSQL descartável sem rede. Definir `MIGRATION_IMAGE_ID` com o ID completo da imagem também aplica o novo esquema duas vezes nessa cópia e compara os registros antigos.

Para ensaiar a recuperação fora da VPS, rode o teste de jogo com `DM_TEST_KEEP_ROOM=1`. Ele deixa uma sala sintética com um bloco escavado e uma venda confirmada. Execute `python ops/private/restore-external.py --host "$WRITER" --known-hosts "$WRITER_KEYS" --identity "$SSH_KEY" --output "$BACKUP_DIR"` na estação com Docker e PostgreSQL 16 em cache. O script aceita somente o banco isolado com contas de teste, grava o arquivo fora do servidor, restaura a cópia e compara as contas, sessões, salas, blocos, itens e, nas versões que já a possuem, a fila de entrega.

Com o escritor e a réplica em VPSs distintas, `ops/private/test-promotion.py` interrompe o escritor do exercício e exige HTTP 503 nas duas origens. O script copia a réplica parada em uma instância descartável sem rede, promove a cópia, testa escrita e compara contas, sessões, salas, blocos e itens. A cópia promovida é encerrada antes do retorno do escritor original. Os parâmetros são `--writer`, `--peer`, `--writer-known-hosts`, `--peer-known-hosts` e `--identity`.

Para atualizar o exercício, mantenha os arquivos `docker save` da versão anterior e da nova, ambos exportados com a tag `deep-mine:lb-final`. Execute `python ops/private/update.py --host "$ORIGIN" --known-hosts "$HOST_KEYS" --identity "$SSH_KEY" --base "$OLD_ARCHIVE" --release "$NEW_ARCHIVE"` primeiro no escritor e depois na réplica. O instalador reutiliza as camadas que conferem pelo digest, aplica a migração no escritor, transfere os arquivos do cliente e verifica a prontidão antes de trocar o índice. Em caso de falha de ativação, restaura a configuração da imagem e o índice anteriores.

Para ensaiar a queda de um processo na mesma VPS, o complemento `test-second-origin.yml` disponibiliza um segundo HTTPS em loopback na porta 19444. No diretório privado do host, gere a configuração com `sed 's/10.246.233.3:9001/10.246.233.7:9001/' nginx.conf >test-nginx.conf` e aplique `chmod 644 test-nginx.conf`. Suba apenas os serviços `test-app` e `test-web` com os dois arquivos Compose. Encaminhe as portas 19443 e 19444 para a bancada e execute o teste de drenagem. Ao terminar, remova os dois contêineres auxiliares com `docker compose -f compose.yml -f test-second-origin.yml rm -s -f test-app test-web`.

### Reproduzir o aceite entre máquinas

`ops/private/acceptance.py` encaminha os dois HTTPS por SSH com as chaves de host conhecidas. Com `--save`, guarda uma credencial e o estado esperado do jogador de teste em um arquivo privado da bancada. Com `--resume`, autentica o mesmo jogador e confere o último recibo, a sala, o mundo e o inventário.

```sh
python ops/private/acceptance.py --first "$FKB1" --second "$FKB2" \
  --first-known-hosts "$KEYS_FKB1" --second-known-hosts "$KEYS_FKB2" \
  --identity "$SSH_KEY" --ca "$CA" --save "$CHECKPOINT"
```

Para medir carga nas duas origens, use os mesmos argumentos de conexão com `--load-players 12 --load-seconds 60 --group-size 4`. Os jogadores se distribuem em três salas compartilhadas entre as origens. Use `--group-size 1` para reproduzir a medição solo. Os percentis cobrem o envio do movimento até o recebimento da confirmação.

`ops/private/switchover.py` faz a promoção planejada de uma réplica física no exercício. Ele drena as aplicações, fecha o acesso de escrita do papel do jogo, espera que a candidata aplique o último WAL, para o primário antigo e desativa seu reinício antes da promoção. A cópia anterior é preservada. A chave de entrada do antigo escritor é retirada. Um novo diretório recebe a réplica do primário promovido. O tráfego de replicação usa uma conexão SSH independente das consultas do jogo. Se o primário estiver inacessível, é preciso comprovar seu isolamento pela infraestrutura antes de uma promoção manual.

`ops/private/test-return.py` executa o retorno completo do jogo de teste para a Edu a partir da topologia com primário na FKB2. Ele confere a mesma partida com os dois servidores de jogo FKB parados e recompõe as três origens ao final. Para examinar sessões retomadas, comandos reenviados e erros de transação, consulte `/health` por origem. No primário, a consulta abaixo mostra quantas salas ficaram sem sessão válida e quantos eventos aguardam entrega.

```sql
SELECT (SELECT count(*) FROM dm_rooms r WHERE NOT EXISTS
  (SELECT FROM dm_sessions s WHERE s.room=r.id AND s.expires>now())) AS salas_sem_jogador,
  (SELECT count(*) FROM dm_room_events) AS eventos_pendentes;
```

### Entrada de produção preparada

O pacote inativo de cada máquina está em `/srv/deep-mine-release`. Ele contém `site/`, `origin.conf`, `docker-compose.yml`, `deploy.sh` e `release.env` com o digest verificado, a porta de loopback e a configuração pública do jogo. Para a futura publicação, carregue `release.env` com exportação de variáveis e forneça as credenciais do banco, a chave JWT e o endereço do proxy de produção pelo meio de segredos do ambiente. O script `ops/private/prepare-ingress.py` prepara esse pacote. Ele usa as redes oficiais da Cloudflare e envia apenas o CSR para a emissão do certificado. A chave privada fica na VPS. O ensaio `test-ingress.sh` valida o certificado com SNI, a recusa de acesso direto e cada arquivo estático em uma porta aleatória de loopback.

Na futura publicação, a FKB1 e a Edu usam o Nginx do host. A configuração preparada da Edu substitui o virtual host do jogo na virada. Na FKB2 o pacote inclui `origin-docker.yml` para o Nginx com a porta 443 restrita ao endereço da interface de entrada. O proxy procura o servidor real em 127.0.0.1, na porta 19001 nas FKBs e 9001 na Edu. Antes de publicar, a instância do jogo deve responder com as contas e o banco de produção. As credenciais da bancada se destinam apenas aos testes.

### Publicação da versão do jogo

- Exporte `GAME_IMAGE` com o ID imutável da imagem já carregada no Docker, ou com `registro/imagem@sha256:…`, e `STATIC_ROOT` com o diretório de documentos do Nginx. Publique o mesmo digest nas duas origens. A imagem contém servidor, Prisma, SQL e cliente Vite.
- Defina `DATABASE_URL` para o endpoint privado que segue o **único primário**. O serviço precisa de leitura e escrita nas tabelas da aplicação e visibilidade de `pg_stat_replication` para a prontidão. Restrinja a conexão por rede privada e configure TLS conforme o certificado do banco. Para aplicar o esquema com um usuário de DDL separado, exporte `MIGRATION_DATABASE_URL` e conceda ao usuário do jogo os privilégios nas tabelas criadas.
- Configure `synchronous_standby_names` no PostgreSQL e provisione a réplica promovível. Em produção, `REQUIRE_SYNC_REPLICA=true` exige uma réplica síncrona em streaming com até 16 MiB de atraso observado para admitir comandos. As transações de jogo aguardam a aplicação remota. Configure o papel usado por Prisma com `synchronous_commit=on` ou `remote_apply` para as contas. A disponibilidade durante a perda de uma máquina depende de ainda existir primário com réplica síncrona elegível. Com apenas duas cópias, as confirmações param até recompor a redundância.
- Distribua o mesmo `JWT_SECRET` e defina `ALLOWED_ORIGINS` com as URLs exatas. Em `TRUSTED_PROXY_IPS`, informe os endereços dos proxies que **o processo dentro do contêiner enxerga**. O último Nginx precisa sobrescrever `X-Real-IP` com o IP verificado. Na entrada Cloudflare, configure os intervalos oficiais no módulo realip do Nginx e restrinja a origem aos proxies previstos. Mantenha o upgrade WebSocket em `/ws` e o encaminhamento de `/api/` e `/ready` para o serviço em loopback.
- Execute `./deploy.sh` em cada origem drenada. O script interrompe a publicação se a atualização de esquema ou a prontidão da imagem falhar. O SQL usa um bloqueio compartilhado entre as origens e pode ser reaplicado. Os assets existentes ficam disponíveis e o índice do site é substituído ao final. Use `/ready` na sonda de admissão e `/health` para inspecionar o processo.

## Primeira virada e retorno

O protocolo introduzido é `deep-mine.v1`. As partidas anteriores a essa versão vivem apenas na memória da Edu. Programe a primeira troca com as salas antigas encerradas e peça aos navegadores antigos que recarreguem. As três origens de recuperação precisam executar uma versão que entenda o protocolo e os dados gravados. Uma imagem anterior à persistência não consegue retomar essas salas.

Antes de promover uma réplica, isole o escritor antigo no nível da infraestrutura e confirme o isolamento. Promova a cópia síncrona selecionada, aponte o endpoint privado para ela e recomponha a replicação. A origem volta a admitir sessões quando `/ready` responde 200. Para devolver o tráfego à Edu, conecte a Edu ao escritor válido e aos mesmos dados, teste login e retomada e aplique a mudança conjunta do balanceador. A orquestração da Cloudflare e o aceite dos oito produtos pertencem à operação global descrita em `PRONTIDAO-LOAD-BALANCING.md`.
