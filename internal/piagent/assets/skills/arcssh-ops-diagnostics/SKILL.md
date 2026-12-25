---
name: arcssh-ops-diagnostics
description: Linux 服务器安全排查手册：覆盖 CPU、内存、磁盘、端口网络、systemd、Nginx、MySQL、Redis 与 Docker 的只读排查套路。
---

# Linux 服务器安全只读排查手册

排查故障时遵循「先总览指标 → 再定位进程/端口 → 最后核查配置与近期日志」的顺序。`arcssh_exec_readonly` 支持安全只读过滤管道（如 `netstat -antp | grep :8504 | head -n 80`、`ps -ef | grep mysql`、`ss -ant | awk '{print $1}' | sort | uniq -c`），请优先在远端用管道和 `head`/`tail` 精简输出体积；严禁为了二次解析远程输出而调用本机 `run_command` / PowerShell / bash。仍禁止写入重定向（`>`）、命令替换（`$(...)`）及任何变更操作。

## 一、系统资源总览（第一步）

- 先调用 `arcssh_host_status` 获取 CPU、内存、磁盘、负载与网卡实时快照。
- 需要补充进程与端口画像时，调用 `arcssh_discover_services` 一次拿到监听端口、进程路径、工作目录与内存占比。

## 二、常见故障只读排查清单

### 1. CPU 飙高 / 负载异常
- `uptime`：核对 1/5/15 分钟平均负载与机器逻辑核数（`nproc`）。
- `ps -eo pid,ppid,user,%cpu,%mem,etime,comm --sort=-%cpu`：找出高 CPU 进程。
- `vmstat 1 3`：区分用户态计算飙高（`us`）、内核态高（`sy`）还是磁盘 IO 等待（`wa`）。

### 2. 内存紧张 / OOM 排查
- `free -h`：核对 `available` 可用内存与 Swap 使用率（注意区分 buff/cache 与真实占用）。
- `ps -eo pid,user,%mem,rss,comm --sort=-%mem`：定位常驻内存最高进程。
- `journalctl -k -n 100 --no-pager` 或 `dmesg -T`：检查是否发生 `Out of memory: Killed process`。

### 3. 磁盘空间与 inode 耗尽
- `df -h`：检查各挂载点容量占用率。
- `df -ih`：容量未满但报 `No space left on device` 时检查 inode 是否耗尽。
- `lsblk`：确认块设备与挂载点对应关系。
- 定位大日志目录后，结合 `arcssh_sftp_list` 查看具体大文件，不要随意直接删除正在被进程占用的日志文件。

### 4. 端口监听与网络连通
- `ss -tulpn`：查看 TCP/UDP 监听端口及对应进程 PID。
- `ss -s`：检查总连接数、`TIME-WAIT` 与 `CLOSE-WAIT` 堆积情况。
- `ip addr` 与 `ip route`：核对网卡地址与默认路由。
- 使用 `arcssh_sftp_read` 检查 `/etc/resolv.conf` 与 `/etc/hosts`。

### 5. systemd 服务故障
- `systemctl --failed --no-pager`：列出所有处于失败状态的单元。
- `systemctl status <service> --no-pager`：查看主进程退出码、内存限制与最近状态。
- `journalctl -u <service> -n 120 --no-pager`：读取该服务最近 120 条启动与报错日志。

### 6. Nginx 排查
- `systemctl status nginx --no-pager`：检查运行状态与配置重载结果。
- `nginx -t`：只读校验配置文件语法及主配置文件路径。
- 用 `arcssh_sftp_tail` 读取 `/var/log/nginx/error.log`（重点关注 `upstream timed out`、`Connection refused`、`502/504`、`permission denied`）。

### 7. MySQL / Redis 排查
- `systemctl status mysqld --no-pager`、`systemctl status mariadb --no-pager`、`systemctl status redis --no-pager`（或 `redis-server`）。
- 核对监听地址（是否仅绑定 `127.0.0.1`）及磁盘可用空间（磁盘满会导致写入卡死与 binlog/AOF 失败）。
- 用 `arcssh_sftp_tail` 查看数据库错误日志或慢查询日志，不在未确认前修改配置参数。

### 8. Docker 容器排查
- `docker ps -a`：核对容器退出状态（`Exited (137)` 多为 OOM、`Exited (1)` 多为应用异常）与重启次数。
- `docker stats --no-stream`：一次拉取各容器 CPU/内存/网络即时快照。
- `docker logs --tail 100 <container>`：查看目标容器最近 100 行输出。
- `docker system df`：核查镜像、容器层与构建缓存是否占满磁盘。

## 三、诊断结论输出格式

每次排查完成后，请按以下精炼结构输出：
1. **核心结论**：一句话说明根因或当前健康状态。
2. **关键证据**：列出核实到的指标、退出码、日志关键行与路径。
3. **处理建议**：按风险从低到高给出建议步骤；若需变更配置或重启服务，同时注明校验与回滚方式。
