## Infraestrutura comercial compartilhada

O repositório Sentinel-Infrastructure administra PostgreSQL, Redis, Patroni, etcd, Redis Sentinel, proxies, rede e backups de produção. Use as conexões e credenciais entregues no onboarding do produto. Ao migrar, a aplicação recebe um endpoint estável de escrita e acesso ao seu próprio namespace Redis. A aplicação conserva suas migrations, contratos de negócio, tratamento de reconexão e idempotência.

Coordene no Sentinel-Infrastructure mudanças aos serviços de dados, promoções e rotas. Contêineres PostgreSQL e Redis criados por este projeto são exclusivos de desenvolvimento, testes ou homologação. Instalações comerciais legadas permanecem sob o procedimento de migração validada até sua retirada. Uma resposta perdida em pagamento ou ação externa exige consulta ao recibo ou reconciliação com o provedor antes de repetir o efeito.
