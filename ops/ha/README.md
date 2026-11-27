# Failover do Deep Mine

FKB1 inicia como primária. As duas FKBs servem o jogo. Cada uma tem um HAProxy privado que encaminha PostgreSQL para a FKB que responde HTTP 200 a `/primary` do Patroni. A troca do banco encerra conexões antigas, inclusive as de notificações e do Prisma. O navegador retoma a sessão e reenvia o comando cujo recibo ficou pendente.

Cada FKB recebe um voto no etcd. Um terceiro voto fica em um servidor independente das duas FKBs e da Edu. Dois votos elegem o primário. Uma FKB que volta entra como réplica e recebe as jogadas acumuladas. Se a FKB2 estiver atendendo como primária, a volta da FKB1 preserva a partida em andamento na FKB2.

| Instalação no terceiro servidor | Configuração dinâmica do Patroni | Gravações durante a queda de uma FKB |
| --- | --- | --- |
| Voto e cópia do banco | `synchronous_mode_strict=true`, `synchronous_node_count=2` e `nofailover=true` apenas no terceiro banco | A FKB sobrevivente e a terceira máquina aplicam a jogada antes do recibo |
| Apenas voto | `synchronous_mode_strict=false` e `synchronous_node_count=1` | O primário confirma com uma cópia enquanto o par estiver indisponível. Nesse intervalo, a perda do último disco atualizado pode perder jogadas |

O jogo usa `REQUIRE_SYNC_REPLICA=true` nos dois modos. O PostgreSQL usa `synchronous_commit=remote_apply`. A função de prontidão só aceita gravar sem uma réplica configurada quando o banco possui a marca `deepmine.patroni_managed=on` e o Patroni já liberou a exigência de réplica. O banco legado conserva a regra que exige a réplica.

## Reproduzir a falha em uma estação com Docker

Os comandos usam as dependências de desenvolvimento do servidor e do cliente, além de Chromium. Em Linux, `CHROME_PATH` pode apontar para o executável do navegador. No Windows o teste procura o Chrome instalado em Program Files.

```sh
docker build -t deep-mine:patroni-4.1.5 ops/ha
docker build -t deep-mine:ha-drill -f server/Dockerfile .
npm --prefix client run build
node server/tests/host-failover.mjs
node server/tests/host-failover.mjs --third-copy
```

Cada ensaio cria volumes, redes e credenciais próprios. Uma aba Chromium passa por um balanceador HTTP e usa a classe de conexão do jogo. O teste retém um recibo que o banco já confirmou e encerra de uma vez o jogo, o proxy do banco, o PostgreSQL e o voto de uma FKB. Mede a pausa até o recibo do comando seguinte, confere a posição e a revisão do mundo, testa login e verifica o retorno da réplica. Repete a falha com a outra FKB e isola um primário ainda ligado da maioria dos votos. Ao final remove os recursos daquele ensaio.

## Instalação nas VPSs

O pacote de HA em `releases` é inativo. As composições de HA iniciam um projeto Docker separado, chamado `deep-mine-ha`. A aplicação continua usando a conexão definida em `/srv/deep-mine-production/secret/game.env` até a virada.

1. No host independente e nas FKBs, configurar a malha privada com chaves próprias e endereços individuais. Os serviços escutam no IP WireGuard do host. Permitir entre os membros as portas TCP 25379 e 25380 para etcd, 25434 para PostgreSQL e 25435 para a API do Patroni. O proxy local usa `10.246.234.11` na ponte Docker do jogo e precisa alcançar as portas 25434 e 25435 do próprio IP WireGuard. Validar os caminhos de cada origem, inclusive o acesso ao próprio host.
2. Instalar `cluster.yml` na pasta `ha`. O arquivo `.env` dessa pasta define `DM_VOTER` (`fkb1`, `fkb2` ou `witness`), `DM_VPN_IP`, `DM_FKB1_IP`, `DM_FKB2_IP` e um `DM_CLUSTER_TOKEN` próprio do grupo. `DM_ETCD_INITIAL_CLUSTER` lista cada nome associado a `https://IP:25380`. `DM_ETCD_HOSTS` lista os endereços `IP:25379`. As instâncias usam discos persistentes. Cada `vote-data` e chave privada pertence ao usuário 65532 do serviço.
3. Emitir certificados individuais com a CA do projeto. Em `secret/vote-tls` instalar `ca.pem`, `member.pem` e `member.key`. O certificado de cada membro cobre seu IP privado e admite autenticação de cliente e servidor. Em cada host de banco, `secret/database-tls` recebe `ca.pem`, `client.pem` e `client.key`. O usuário `postgres` da imagem precisa ler esses arquivos e escrever em `database-data`. A chave da CA fica com o operador.
4. Nos hosts de banco, `secret/node.yml` contém as senhas de `postgresql.authentication.superuser` e `postgresql.authentication.replication` e a autenticação da API em `restapi.authentication`. Na terceira máquina com dados, incluir as tags de `replica-only.yml` nesse arquivo. Iniciar os três votos e verificar a saúde dos três membros por TLS. Iniciar o banco da FKB1 primeiro, verificar quem tem o bloqueio de liderança e só então iniciar as réplicas. Aplicar a configuração dinâmica da tabela com `patronictl edit-config`. A base da imagem inicia em modo síncrono estrito.
5. Instalar `local-writer.yml` e `writer.cfg` nas duas FKBs. A composição local liga o proxy ao endereço `dm-ha-writer:5432` da rede privada do jogo. Conferir nos dois proxies que apenas a FKB primária passa na sonda e que a réplica aparece síncrona no banco e elegível no etcd.
6. O cluster legado foi criado com checksums e `wal_log_hints` desligados. Fazer a migração para volumes novos, preservando o banco legado. Restaurar uma cópia de ensaio, aplicar as migrações e conferir as contas, sessões, salas, posições, recibos e eventos. Para a cópia final, drenar as origens, bloquear o login do papel da aplicação antiga e encerrar suas conexões antes do dump. Restaurar o dump final, ajustar proprietário e privilégios do papel do jogo, aplicar a migração atual e comparar os dados antes de abrir a escrita. Preservar o segredo JWT e as credenciais de jogo.
7. Apontar as duas aplicações para `dm-ha-writer:5432`. Instalar `ops/production/backup.sh` e ativar o timer em cada FKB. Criar `ha/ACTIVE` em cada host após a virada para selecionar o banco gerenciado no backup. Fazer um dump e restaurá-lo em um PostgreSQL separado. Validar login, reconexão e uma jogada nova pelo domínio público. A partir da primeira gravação no novo cluster, qualquer retorno ao legado requer reconciliar os dados novos.

O ensaio de aceitação na produção deve atingir apenas os serviços do Deep Mine de cada FKB. Usar uma sessão de jogo persistente, manter a outra origem observável e conferir a identidade, o recibo e uma gravação nova em cada cenário. Registrar o tempo percebido pelo navegador e o retorno da máquina como réplica.

Se as duas FKBs já tiverem formado o grupo de preparação, acrescentar a testemunha ao grupo existente com `etcdctl member add witness --peer-urls=https://IP:25380 --learner`. Usar a lista de membros retornada pelo comando e `DM_ETCD_INITIAL_STATE=existing` no novo host. Após sincronizar o log, promover o membro com `etcdctl member promote ID`, atualizar os endereços nas FKBs e confirmar os três membros votantes com `member list` e `endpoint health`. Manter a escrita pública no banco legado até concluir a virada.

A unidade `deep-mine-ha.service` sobe os serviços depois do Docker e de `wg-quick@dmprod0`. Nas FKBs, `services.env` contém `COMPOSE_FILE=cluster.yml:local-writer.yml` e `COMPOSE_PROFILES=database`. Na testemunha, usar `COMPOSE_FILE=cluster.yml` e habilitar o perfil `database` apenas se ela guardar a terceira cópia. O material da CA fica no diretório restrito do operador Windows em `%LOCALAPPDATA%\PontesOps\ha\deep-mine-automatic-v1`.
