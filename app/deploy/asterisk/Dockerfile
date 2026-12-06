FROM public.ecr.aws/ubuntu/ubuntu:22.04

ARG ASTERISK_VERSION=22.12.0
ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    build-essential ca-certificates curl wget pkg-config autoconf automake libtool libtool-bin bison flex \
    libedit-dev libjansson-dev libxml2-dev libsqlite3-dev uuid-dev libssl-dev \
    libncurses5-dev libnewt-dev libcurl4-openssl-dev libspeexdsp-dev \
    libogg-dev libvorbis-dev libopus-dev libasound2-dev libsrtp2-dev \
    libspandsp-dev libgsm1-dev libpopt-dev libsystemd-dev libical-dev \
    liburiparser-dev liblua5.2-dev libpq-dev libmariadb-dev \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /usr/src
# Build for the oldest CPU feature set exposed by the production VM.
# GitHub runners may expose AVX/AVX2 while the production hypervisor only
# exposes baseline x86-64 + SSE2; native compiler tuning would SIGILL there.
ENV CFLAGS="-O2 -march=x86-64 -mtune=generic -mno-avx -mno-avx2 -mno-avx512f"
ENV CXXFLAGS="-O2 -march=x86-64 -mtune=generic -mno-avx -mno-avx2 -mno-avx512f"
RUN set -eux; \
    curl --retry 5 --retry-all-errors -fsSLo asterisk.tar.gz \
      "https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-${ASTERISK_VERSION}.tar.gz"; \
    curl --retry 5 --retry-all-errors -fsSLo asterisk.sha256 \
      "https://downloads.asterisk.org/pub/telephony/asterisk/asterisk-${ASTERISK_VERSION}.sha256"; \
    expected="$(awk 'NR == 1 {print $1}' asterisk.sha256)"; \
    test "${#expected}" -eq 64; \
    printf '%s  %s\n' "$expected" /usr/src/asterisk.tar.gz | sha256sum -c -; \
    tar -xzf asterisk.tar.gz; \
    cd "asterisk-${ASTERISK_VERSION}"; \
    ./configure --prefix=/usr --sysconfdir=/etc --localstatedir=/var --libdir=/usr/lib \
      --with-pjproject-bundled --with-jansson-bundled --with-srtp; \
    make menuselect; \
    menuselect/menuselect \
      --enable chan_websocket \
      --enable res_http_websocket \
      --enable res_ari \
      --enable res_ari_channels \
      --enable res_ari_bridges \
      --enable chan_pjsip \
      --enable res_pjsip \
      --enable res_srtp \
      menuselect.makeopts; \
    make -j2; \
    make install; \
    make samples; \
    test -s /usr/lib/asterisk/modules/chan_websocket.so; \
    test -s /var/lib/asterisk/documentation/core-en_US.xml; \
    install -d -m 0755 /usr/share/asterisk-documentation; \
    cp -a /var/lib/asterisk/documentation/. /usr/share/asterisk-documentation/; \
    test -s /usr/share/asterisk-documentation/core-en_US.xml; \
    test -s /usr/sbin/asterisk; \
    test -s /usr/lib/asterisk/modules/chan_websocket.so; \
    test -s /usr/lib/asterisk/modules/res_http_websocket.so; \
    test -s /usr/lib/asterisk/modules/res_ari.so; \
    test -s /usr/lib/asterisk/modules/res_ari_channels.so; \
    test -s /usr/lib/asterisk/modules/res_ari_bridges.so; \
    test -s /usr/lib/asterisk/modules/chan_pjsip.so; \
    test -s /usr/lib/asterisk/modules/res_srtp.so; \
    rm -rf /usr/src/asterisk-${ASTERISK_VERSION} /usr/src/asterisk.tar.gz /usr/src/asterisk.sha256

COPY entrypoint.sh /usr/local/bin/asterisk-entrypoint
RUN chmod 0755 /usr/local/bin/asterisk-entrypoint

RUN groupadd --system --gid 10001 asterisk \
    && useradd --system --uid 10001 --gid 10001 --home-dir /var/lib/asterisk \
       --shell /usr/sbin/nologin asterisk \
    && install -d -o asterisk -g asterisk /var/lib/asterisk /var/log/asterisk \
       /var/spool/asterisk /run/asterisk \
    && install -d -o root -g asterisk -m 0750 /etc/asterisk

USER 10001:10001
EXPOSE 8088/tcp
ENTRYPOINT ["/usr/local/bin/asterisk-entrypoint"]
CMD ["-f", "-C", "/etc/asterisk/asterisk.conf"]
