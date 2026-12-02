PS5_PAYLOAD_SDK ?= $(HOME)/ps5-payload-sdk
include $(PS5_PAYLOAD_SDK)/toolchain/prospero.mk
OUT := ../server/downloads/psstats-connect.elf
PS5_APP_SDK ?= $(HOME)/ps5link-sdk
LINKER := $(PS5_APP_SDK)/linker
HOST_CC ?= cc
CFLAGS := -std=c11 -Wall -Wextra -Werror -O2 -fPIC -fplt -I. -Ivendor/cjson
BUILD := build
OBJS := $(BUILD)/application_entry.o $(BUILD)/companion.o $(BUILD)/device_link.o $(BUILD)/binding.o $(BUILD)/profile.o $(BUILD)/sdk_net.o $(BUILD)/json_alloc.o $(BUILD)/cJSON.o
LINKER_SRCS := $(addprefix $(LINKER)/,link_real.c elf_object.c linker.c dynwriter.c catalog.c catalog_extra.c catalog_lookup.c nid.c sha1.c)
.PHONY: all clean host-test
all: $(OUT)
$(OUT): $(OBJS) $(BUILD)/link-native
	mkdir -p $(dir $@)
	$(BUILD)/link-native $@ $(OBJS)
$(BUILD)/link-native: native_catalog.c $(LINKER_SRCS) | $(BUILD)
	$(HOST_CC) -O2 -I$(LINKER) -Wl,--wrap=catalog_find -o $@ native_catalog.c $(LINKER_SRCS)
$(BUILD):
	mkdir -p $@
$(BUILD)/%.o: %.c profile.h psstats_companion.h | $(BUILD)
	$(CC) $(CFLAGS) -DPS5_USERLAND -c -o $@ $<
$(BUILD)/cJSON.o: vendor/cjson/cJSON.c vendor/cjson/cJSON.h | $(BUILD)
	$(CC) $(CFLAGS) -Wno-unreachable-code-generic-assoc -Dmalloc=psstats_json_alloc -Dfree=psstats_json_free -Drealloc=psstats_json_realloc -c -o $@ $<
host-test:
	sh tests/run.sh
clean:
	rm -rf $(BUILD) $(OUT) /tmp/psstats-sdk_net.o
