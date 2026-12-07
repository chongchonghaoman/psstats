PS5_HOST ?= ps5
PS5_PORT ?= 9021

VERSION := $(shell awk '$$2 == "PSSTATS_TV_VERSION" {gsub(/"/,"",$$3); print $$3}' src/tv_app.h)

ifdef PS5_PAYLOAD_SDK
    include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
else
    $(error PS5_PAYLOAD_SDK is undefined)
endif

HOST_CC     ?= cc
OUT_DIR     := ../out
BUILD_DIR   := build
ELF         := $(OUT_DIR)/psstats-v$(VERSION).elf
SHA         := $(ELF).sha256

BEARSSL_DIR := ../survey/external/bearssl
SQLITE_DIR  := ../survey/external/sqlite
CERTS_DIR   := ../survey/certs
PAYLOAD_SRC := ../payload/src
CJSON_DIR   := ../companion/vendor/cjson

TRUST_H     := $(PAYLOAD_SRC)/trust_anchors.h
ASSETS_H    := $(BUILD_DIR)/tv_assets.h
CERT_FILES  := $(wildcard $(CERTS_DIR)/*.pem)

SRCS        := src/main.c src/tv_common.c src/collector.c src/cloud_sync.c src/tile.c src/httpd.c
OBJS        := $(patsubst src/%.c,$(BUILD_DIR)/%.o,$(SRCS))
OBJS        += $(BUILD_DIR)/net.o $(BUILD_DIR)/config.o $(BUILD_DIR)/json.o $(BUILD_DIR)/cJSON.o

BEARSSL_SRCS := $(shell find $(BEARSSL_DIR)/src -name '*.c' | sort)
BEARSSL_OBJS := $(patsubst $(BEARSSL_DIR)/src/%.c,$(BUILD_DIR)/bearssl/%.o,$(BEARSSL_SRCS))
SQLITE_O     := $(BUILD_DIR)/sqlite3.o

CFLAGS      := -std=c11 -Wall -Wextra -Werror -O2 -g -Isrc -I$(BUILD_DIR) -I$(PAYLOAD_SRC) -I$(BEARSSL_DIR)/inc -I$(SQLITE_DIR) -I$(CJSON_DIR)
PAY_CF      := -Wall -Werror -O2 -g -I$(PAYLOAD_SRC) -I$(BEARSSL_DIR)/inc
BEARSSL_CF  := -O2 -w -DBR_USE_UNIX_TIME=1 -DBR_USE_URANDOM=0 -DBR_RDRAND=0 -I$(BEARSSL_DIR)/inc -I$(BEARSSL_DIR)/src
SQLITE_CF   := -O2 -w -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION \
               -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_OMIT_WAL=0 -DSQLITE_TEMP_STORE=3

LDFLAGS     := -lpthread -lSceSystemService -lSceUserService -lSceAppInstUtil -lSceNetCtl -lSceNet -lSceSsl -lSceHttp2 -lSceRandom

.PHONY: all clean host-test test

all: $(ELF) $(SHA)

$(OUT_DIR) $(BUILD_DIR):
	mkdir -p $@

$(TRUST_H): $(CERT_FILES) ../tools/gen_trust_anchors.py
	python3 ../tools/gen_trust_anchors.py $(CERTS_DIR) $(TRUST_H)

$(ASSETS_H): src/tv_app.h tools/gen_assets.py web/index.html web/tv_extra.css web/screen_tv.js \
             ../companion/display/screen.css ../server/library.js ../server/vendor/qrcode.js \
             ../server/icons/icon-192.png ../server/icons/icon-512.png | $(BUILD_DIR)
	python3 tools/gen_assets.py .. $(VERSION) $@

$(BUILD_DIR)/%.o: src/%.c $(ASSETS_H) $(TRUST_H) | $(BUILD_DIR)
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD_DIR)/net.o: $(PAYLOAD_SRC)/net.c $(TRUST_H) | $(BUILD_DIR)
	$(CC) $(PAY_CF) -c -o $@ $<

$(BUILD_DIR)/config.o: $(PAYLOAD_SRC)/config.c | $(BUILD_DIR)
	$(CC) $(PAY_CF) -c -o $@ $<

$(BUILD_DIR)/json.o: $(PAYLOAD_SRC)/json.c | $(BUILD_DIR)
	$(CC) $(PAY_CF) -c -o $@ $<

$(BUILD_DIR)/cJSON.o: $(CJSON_DIR)/cJSON.c $(CJSON_DIR)/cJSON.h | $(BUILD_DIR)
	$(CC) -O2 -w -I$(CJSON_DIR) -c -o $@ $<

$(BUILD_DIR)/bearssl/%.o: $(BEARSSL_DIR)/src/%.c
	mkdir -p $(dir $@)
	$(CC) $(BEARSSL_CF) -c -o $@ $<

$(SQLITE_O): $(SQLITE_DIR)/sqlite3.c | $(BUILD_DIR)
	$(CC) $(SQLITE_CF) -c -o $@ $<

$(ELF): $(OBJS) $(BEARSSL_OBJS) $(SQLITE_O) | $(OUT_DIR)
	$(CC) $(CFLAGS) -o $@ $^ $(LDFLAGS)

$(SHA): $(ELF)
	sha256sum $< > $@

host-test:
	HOST_CC="$(HOST_CC)" sh tests/host_test.sh

clean:
	rm -rf $(BUILD_DIR) $(ELF) $(SHA)

test: $(ELF)
	$(PS5_DEPLOY) -h $(PS5_HOST) -p $(PS5_PORT) $^
