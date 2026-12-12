# KVN Link

Веб-панель управления подключениями `sing-box-lx` для роутеров Keenetic с установленным Entware.

## Возможности

- **VPN-туннели**: VLESS (без Reality), AmneziaWG 3.1, Naive и SOCKS5. Интерфейсы `OpkgTun*` можно использовать в **HydraRoute Neo** для маршрутизации нужных доменов и сервисов.
- **Локальные SOCKS5-прокси**: публикация прокси на LAN-адресе роутера с привязкой к выбранному VPN.
- **Вход под учёткой роутера**: авторизация логином и паролем веб-интерфейса Keenetic.
- **Обновления из интерфейса**: проверка и установка новых версий **KVN Link** и ядра **sing-box-lx**.

## Требования

- Роутер **Keenetic** с установленным **Entware** (`/opt`) и SSH-доступом.
- Компонент KeeneticOS **«Модули ядра подсистемы Netfilter (Xtables-addons)»** (для `MASQUERADE` на туннельных интерфейсах).

## Установка

Подключитесь к Entware по SSH и выполните:

```sh
curl -Ls "https://raw.githubusercontent.com/denash-git/KVNLink/main/router/install.sh" | sh
```

*(Если в Entware ещё не установлен `curl`, предварительно выполните `opkg update && opkg install curl`.)*

Скрипт доставит недостающие пакеты (`jq`, `tar`, `ip-full`, при необходимости `lighttpd` с модулями), подключит панель к `lighttpd` на порт `2026`, установит ядро `sing-box-lx` (или обновит при наличии обычного `sing-box`) и выведет адрес для входа: `http://<IP-роутера>:2026`.

## Политики подключений Keenetic

Если нужно направить всё устройство целиком через `OpkgTun*` через стандартную политику подключений Keenetic («Приоритеты подключений»), после добавления интерфейса в политику при отсутствии интернета добавьте для неё маршрут по умолчанию через CLI роутера (пример для `Policy0` и `OpkgTun9`):

```sh
ndmc -c "ip route default OpkgTun9 !Policy0"
ndmc -c "system configuration save"
```

## Благодарность

- **SagerNet** — [SagerNet/sing-box](https://github.com/SagerNet/sing-box) — прокси-ядро `sing-box`.
- **Leadaxe** — [Leadaxe/sing-box-lx](https://github.com/Leadaxe/sing-box-lx) — форк `sing-box` с поддержкой XHTTP, AmneziaWG и сборками под Entware.
- **Ground-Zerro** — [Ground-Zerro/HydraRoute](https://github.com/Ground-Zerro/HydraRoute) — HydraRoute / HydraRoute Neo (маршрутизация через `OpkgTun` и концепция панели).
- **Entware** — [Entware/Entware](https://github.com/Entware/Entware) — пакетная среда для роутеров Keenetic.
