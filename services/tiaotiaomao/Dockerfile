# 跳跳猫（短链 / 多线路跳转）镜像：构建上下文 = services/tiaotiaomao
#
# 可选构建参数（.env 里配置，deploy.sh docker 会传给 docker compose）：
#   APT_MIRROR    apt 换国内源（同大西瓜主镜像，例如 mirrors.tuna.tsinghua.edu.cn）
#   CARGO_MIRROR  cargo 换源：填 rsproxy 使用 rsproxy.cn 稀疏索引，或填完整 sparse+https://... 地址；
#                 不填用官方 crates.io（国内服务器下载依赖失败 / 很慢时再配）
ARG APT_MIRROR=
ARG CARGO_MIRROR=

# 构建阶段
FROM rust:1-bookworm AS builder
ARG CARGO_MIRROR
WORKDIR /build
RUN if [ -n "$CARGO_MIRROR" ]; then \
      url="$CARGO_MIRROR"; \
      [ "$url" = "rsproxy" ] && url="sparse+https://rsproxy.cn/index/"; \
      mkdir -p .cargo && \
      printf '[source.crates-io]\nreplace-with = "mirror"\n[source.mirror]\nregistry = "%s"\n' "$url" > .cargo/config.toml; \
    fi
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --locked --release --bin tiaotiaomao

# 运行阶段
FROM debian:bookworm-slim
ARG APT_MIRROR
RUN if [ -n "$APT_MIRROR" ]; then \
      find /etc/apt -type f \( -name '*.sources' -o -name 'sources.list' \) \
        -exec sed -i -E "s#(https?://)(archive\.ubuntu\.com|security\.ubuntu\.com|deb\.debian\.org)#\1${APT_MIRROR}#g" {} + ; \
    fi \
 && apt-get -o Acquire::Retries=5 update \
 && apt-get -o Acquire::Retries=5 install -y --no-install-recommends ca-certificates tzdata \
 && rm -rf /var/lib/apt/lists/*

COPY --from=builder /build/target/release/tiaotiaomao /usr/local/bin/tiaotiaomao

ENV TIAOTIAOMAO_BIND=0.0.0.0 \
    TIAOTIAOMAO_PORT=3000 \
    TIAOTIAOMAO_DB_PATH=/data/tiaotiaomao.db

VOLUME ["/data"]
EXPOSE 3000
ENTRYPOINT ["tiaotiaomao"]
