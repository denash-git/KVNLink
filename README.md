# KVN Link

Веб-панель и конструктор конфигураций `sing-box` для роутеров Keenetic с Entware (`for Keenetic`).
Позволяет поднимать VPN-туннели и локальные SOCKS5-прокси для устройств в сети, формировать интерфейсы `OpkgTun*` для доменной маршрутизации и применять настройки прямо на роутере.

## Что выполняет

- **VPN-подключения** (`VLESS` без Reality, `AmneziaWG 3.1`, `NaiveProxy`, `SOCKS5`) с автоподбором параметров `OpkgTun*` (номер интерфейса, подсеть IPv4/CIDR, MTU, приоритет) и быстрым включением/отключением.
- **SOCKS5-прокси для устройств LAN** с привязкой к выбранному VPN, автоподбором свободного порта, опциональной авторизацией и копированием адреса в один клик.
- **Просмотр, экспорт и применение конфигурации**: подсветка синтаксиса `config.json`, `S40tuns` и `S99sing-box`, проверка ядром `sing-box check` и безопасное применение на роутере с автоматическим откатом при ошибке.
- **Авторизация учётной записью роутера Keenetic** и обновление панели/ядра из раздела **Настройки → Обновление**.

## Как работает

1. **Без лишнего расхода ОЗУ**: веб-интерфейс подключается как drop-in конфиг (`/opt/etc/lighttpd/conf.d/90-kvn-link.conf`, порт `2026`) в уже работающий на Entware `lighttpd` (`S80lighttpd`) с лёгким CGI-бэкендом `api.sh` на `/bin/sh` (без второго веб-сервера).
2. **Авторизация через Keenetic RCI** (`/auth` по схеме challenge-response `MD5 + SHA-256`) — используются логин и пароль веб-интерфейса роутера, сессия хранится в `HttpOnly` cookie.
3. **Хранение конфигурации** на роутере (`/opt/etc/kvn-link/project.json` и `settings.json`) — настройки сохраняются при обновлениях панели и доступны с любого устройства в локальной сети.
4. **Применение на роутере**:
   - формируются `/opt/etc/sing-box/config.json`, `/opt/etc/init.d/S40tuns` и `/opt/etc/init.d/S99sing-box`;
   - утилита `/opt/bin/kvn-link` проверяет конфликты `OpkgTun*` и подсетей с уже существующими интерфейсами Keenetic, подставляет реальный LAN IP моста `br0` в SOCKS5-входы, валидирует JSON через `sing-box check`, перезапускает сервис и контролирует сохранность основного маршрута WAN (при сбое откатывает прошлую рабочую версию).
5. **Совместная работа с HydraRoute Neo**: KVN Link создаёт и поддерживает интерфейсы `OpkgTun*`, через которые HydraRoute Neo маршрутизирует нужные домены и сервисы.

---

## Установка на роутер Keenetic (Entware)

Предварительные требования в KeeneticOS:
- установленный **Entware** (`/opt`) с SSH-доступом;
- компонент KeeneticOS **«Модули ядра подсистемы Netfilter (Xtables-addons)»** (для правил `iptables` / `MASQUERADE` на интерфейсах `OpkgTun`).

Инсталлятор проверяет наличие всех компонентов, переиспользует уже установленный `lighttpd` (если чего-то не хватает — предупреждает и доставляет только недостающее), валидирует конфиг через `lighttpd -t` и не затирает существующие настройки.

### Вариант 1: Установка с GitHub одной командой

Подключитесь к Entware по SSH и выполните:

```sh
opkg update && opkg install curl && curl -Ls "https://raw.githubusercontent.com/denash-git/KVNLink/main/router/install.sh" | sh
```

Скрипт `router/install.sh` проверит зависимости, развернёт панель в `/opt/share/www/kvn-link/`, добавит `/opt/etc/lighttpd/conf.d/90-kvn-link.conf`, при отсутствии ядра скачает `sing-box-lx` и перезапустит `S80lighttpd` — панель откроется на `http://<IP-роутера>:2026`.

### Вариант 2: Ручная установка (сборка архива и перенос)

1. Соберите пакет командой:
   ```sh
   npm run build:router
   ```
   Будет создан архив `dist/kvn-link-router.tar.gz`.
2. Скопируйте его на роутер в `/opt/tmp/` и выполните в SSH Entware:
   ```sh
   cd /opt/tmp
   tar -xzf kvn-link-router.tar.gz
   sh /opt/tmp/kvn-link-router/setup-manual.sh
   rm -rf /opt/tmp/kvn-link-router /opt/tmp/kvn-link-router.tar.gz
   ```

## Управление и обновление на роутере

- Веб-панель: работает через штатный `/opt/etc/init.d/S80lighttpd` (порт настраивается в `/opt/etc/lighttpd/conf.d/90-kvn-link.conf`).
- Утилита роутера:
  ```sh
  /opt/bin/kvn-link check           # проверить версию sing-box-lx
  /opt/bin/kvn-link update          # установить/обновить ядро sing-box-lx
  /opt/bin/kvn-link rollback-core   # откатить прошлое ядро
  /opt/bin/kvn-link self-update     # обновить панель с GitHub (с сохранением настроек)
  ```
- В интерфейсе в разделе **Настройки → Обновление** доступны ручная проверка релизов с подтверждением установки и отключаемое автообновление раз в сутки (по умолчанию выключено).

---

## На основе чего построен и благодарности

Проект опирается на открытые разработки следующих авторов:

- **SagerNet** — [SagerNet/sing-box](https://github.com/SagerNet/sing-box) — универсальная платформа прокси-ядра `sing-box`.
- **Leadaxe** — [Leadaxe/sing-box-lx](https://github.com/Leadaxe/sing-box-lx) — форк `sing-box` с поддержкой XHTTP и готовыми сборками для роутеров на базе Entware.
- **Ground-Zerro** — [Ground-Zerro/HydraRoute](https://github.com/Ground-Zerro/HydraRoute) — проект HydraRoute / HydraRoute Neo (доменная маршрутизация через `OpkgTun` и подход к развёртыванию на Keenetic).
- **Entware** — [Entware/Entware](https://github.com/Entware/Entware) — пакетный менеджер и Linux-среда для роутеров Keenetic.
