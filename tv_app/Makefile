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
MINIZ_DIR   := ../survey/external/miniz
CERTS_DIR   := ../survey/certs
PAYLOAD_SRC := ../payload/src
CJSON_DIR   := ../companion/vendor/cjson

TRUST_H     := $(PAYLOAD_SRC)/trust_anchors.h
ASSETS_H    := $(BUILD_DIR)/tv_assets.h
CERT_FILES  := $(wildcard $(CERTS_DIR)/*.pem)

SRCS        := src/main.c src/tv_common.c src/tv_db.c src/collector.c src/trophy_ps4.c src/activity_time.c src/time_fields.c src/play_clock.c src/cloud_sync.c src/cover_sync.c src/cover_image.c src/tile.c src/httpd.c
SRCS        += src/update.c src/update_install.c src/update_fetch.c src/update_manifest.c
OBJS        := $(patsubst src/%.c,$(BUILD_DIR)/%.o,$(SRCS))
OBJS        += $(BUILD_DIR)/net.o $(BUILD_DIR)/config.o $(BUILD_DIR)/json.o $(BUILD_DIR)/cJSON.o
OBJS        += $(BUILD_DIR)/miniz.o

BEARSSL_SRCS := $(shell find $(BEARSSL_DIR)/src -name '*.c' | sort)
BEARSSL_OBJS := $(patsubst $(BEARSSL_DIR)/src/%.c,$(BUILD_DIR)/bearssl/%.o,$(BEARSSL_SRCS))
SQLITE_O     := $(BUILD_DIR)/sqlite3.o

CFLAGS      := -std=c11 -Wall -Wextra -Werror -Wframe-larger-than=8192 -O2 -g -Isrc -I$(BUILD_DIR) -I$(PAYLOAD_SRC) -I$(BEARSSL_DIR)/inc -I$(SQLITE_DIR) -I$(CJSON_DIR)
PAY_CF      := -Wall -Werror -Wframe-larger-than=8192 -O2 -g -I$(PAYLOAD_SRC) -I$(BEARSSL_DIR)/inc
BEARSSL_CF  := -O2 -w -DBR_USE_UNIX_TIME=1 -DBR_USE_URANDOM=0 -DBR_RDRAND=0 -I$(BEARSSL_DIR)/inc -I$(BEARSSL_DIR)/src
SQLITE_CF   := -O2 -w -DSQLITE_THREADSAFE=0 -DSQLITE_OMIT_LOAD_EXTENSION \
               -DSQLITE_DEFAULT_MEMSTATUS=0 -DSQLITE_TEMP_STORE=3
MINIZ_CF    := -I$(MINIZ_DIR) -DMINIZ_NO_ARCHIVE_APIS -DMINIZ_NO_STDIO -DMINIZ_NO_TIME

LDFLAGS     := -lpthread -lSceSystemService -lSceUserService -lSceAppInstUtil -lSceNetCtl -lSceNet -lSceSsl -lSceHttp2 -lSceRandom

.PHONY: all clean host-test test

all: $(ELF) $(SHA)

$(BUILD_DIR)/update_manifest.o: src/update_public.h src/update_manifest.h
$(BUILD_DIR)/update.o $(BUILD_DIR)/update_install.o $(BUILD_DIR)/update_fetch.o: src/update.h src/update_fetch.h src/update_manifest.h

$(OUT_DIR) $(BUILD_DIR):
	mkdir -p $@

# Without local certificates the checked-in header is used as is.
ifneq ($(CERT_FILES),)
$(TRUST_H): $(CERT_FILES) ../tools/gen_trust_anchors.py
	python3 ../tools/gen_trust_anchors.py $(CERTS_DIR) $(TRUST_H)
endif

$(ASSETS_H): src/tv_app.h tools/gen_assets.py web/index.html web/tv_extra.css web/screen_tv.js \
             ../companion/display/screen.css ../server/library.js ../server/vendor/qrcode.js \
             ../server/icons/icon-192.png ../server/icons/icon-512.png | $(BUILD_DIR)
	python3 tools/gen_assets.py .. $(VERSION) $@

$(BUILD_DIR)/%.o: src/%.c $(ASSETS_H) $(TRUST_H) | $(BUILD_DIR)
	$(CC) $(CFLAGS) -c -o $@ $<

$(BUILD_DIR)/cover_image.o: CFLAGS += $(MINIZ_CF)
$(BUILD_DIR)/cover_image.o: vendor/stb/stb_image.h vendor/stb/stb_image_write.h src/cover_image.h
$(BUILD_DIR)/cover_sync.o $(BUILD_DIR)/collector.o: src/cover_image.h src/collector.h
$(BUILD_DIR)/trophy_ps4.o $(BUILD_DIR)/collector.o: src/trophy_ps4.h
$(BUILD_DIR)/collector.o $(BUILD_DIR)/trophy_ps4.o $(BUILD_DIR)/activity_time.o $(BUILD_DIR)/time_fields.o $(BUILD_DIR)/tv_db.o: src/tv_db.h
$(BUILD_DIR)/activity_time.o $(BUILD_DIR)/collector.o: src/activity_time.h
$(BUILD_DIR)/play_clock.o $(BUILD_DIR)/collector.o $(BUILD_DIR)/activity_time.o: src/title_index.h
$(BUILD_DIR)/time_fields.o $(BUILD_DIR)/activity_time.o $(BUILD_DIR)/collector.o: src/time_fields.h
$(BUILD_DIR)/main.o $(BUILD_DIR)/play_clock.o $(BUILD_DIR)/collector.o $(BUILD_DIR)/cloud_sync.o: src/play_clock.h
$(BUILD_DIR)/play_clock.o $(BUILD_DIR)/time_fields.o: src/activity_time.h
$(BUILD_DIR)/cloud_sync.o $(BUILD_DIR)/cover_sync.o: src/cover_sync.h

$(BUILD_DIR)/miniz.o: $(MINIZ_DIR)/miniz.c $(MINIZ_DIR)/miniz.h | $(BUILD_DIR)
	$(CC) -O2 -w $(MINIZ_CF) -c -o $@ $<

$(BUILD_DIR)/net.o: $(PAYLOAD_SRC)/net.c $(TRUST_H) | $(BUILD_DIR)
	$(CC) $(PAY_CF) -c -o $@ $<

$(BUILD_DIR)/config.o: $(PAYLOAD_SRC)/config.c | $(BUILD_DIR)
	$(CC) $(PAY_CF) -c -o $@ $<

$(BUILD_DIR)/json.o: $(PAYLOAD_SRC)/json.c | $(BUILD_DIR)
	$(CC) $(PAY_CF) -c -o $@ $<

$(BUILD_DIR)/cJSON.o: $(CJSON_DIR)/cJSON.c $(CJSON_DIR)/cJSON.h | $(BUILD_DIR)
	$(CC) -O2 -w -I$(CJSON_DIR) -c -o $@ $<

# Keep the signature verification path portable across the older target and
# the lab CPU. Only these objects use scalar code generation. No changes to
# the standard BearSSL verifier, trust policy, timer, or the rest of TLS.
$(BUILD_DIR)/bearssl/ec/ec_p256_m31.o $(BUILD_DIR)/bearssl/codec/ccopy.o: BEARSSL_CF += -mno-avx -mno-avx2 -fno-vectorize -fno-slp-vectorize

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
