#include "update_manifest.h"
#include "update_public.h"
#include <bearssl.h>
#include <string.h>

/* No allocation, NUL-termination or parser ambiguity for untrusted input.
   The signature covers the exact bytes through the last firmware line. */
typedef struct { const char *pos, *end; } cursor_t;
static int line(cursor_t *c, const char *prefix, const char **value, size_t *len) {
    size_t k = strlen(prefix);
    if ((size_t)(c->end-c->pos) < k || memcmp(c->pos,prefix,k)) return -1;
    const char *start = c->pos+k;
    const char *end = memchr(start,'\n',(size_t)(c->end-start));
    if (!end || end == start) return -1;
    *value=start;
    *len=(size_t)(end-start);
    c->pos=end+1;
    return 0;
}

static int decimal(const char *s, size_t n, uint32_t *result) {
    if (!n || n>10 || (n>1 && *s=='0')) return -1;
    uint64_t x=0;
    for (size_t i=0; i<n; ++i) {
        if (s[i]<'0' || s[i]>'9') return -1;
        x=x*10+(unsigned)(s[i]-'0');
        if (x>UINT32_MAX) return -1;
    }
    *result=(uint32_t)x;
    return 0;
}

static int number(cursor_t *c, const char *prefix, uint32_t *out) {
    const char *s;
    size_t n;
    return line(c,prefix,&s,&n) || decimal(s,n,out);
}

static int from_hex(const char *s, size_t n, unsigned char *out) {
    for (size_t i=0; i<n; ++i) {
        unsigned digit;
        if (s[i]>='0' && s[i]<='9') digit=(unsigned)(s[i]-'0');
        else if (s[i]>='a' && s[i]<='f') digit=(unsigned)(s[i]-'a')+10u;
        else return -1;
        if (i%2) out[i/2]|=(unsigned char)digit;
        else out[i/2]=(unsigned char)(digit<<4);
    }
    return 0;
}

int update_version_code(const char *s) {
    int code=0;
    for (int i=0; i<3; ++i) {
        size_t n=strspn(s,"0123456789");
        uint32_t part;
        if (n>3 || decimal(s,n,&part) || s[n]!=(i==2?'\0':'.')) return -1;
        code=code*1000+(int)part;
        s+=n+1;
    }
    return code;
}

static int verify_signed(const void *data, size_t len, update_manifest_t *out,
                         const char *prefix, size_t prefix_len) {
    if (!data || !out || len<=prefix_len || len>2048 || memchr(data,0,len) ||
        memcmp(data,prefix,prefix_len)) return -1;
    cursor_t c={(const char *)data+prefix_len,(const char *)data+len};
    update_manifest_t tmp={0};
    const char *s;
    size_t n;
    uint32_t size;
    if (line(&c,"version=",&s,&n) || n>=sizeof(tmp.version)) return -1;
    memcpy(tmp.version,s,n);
    if (update_version_code(tmp.version)<0 || number(&c,"build=",&tmp.build) || !tmp.build ||
        number(&c,"size=",&size) || size<64 || size>8388608 ||
        line(&c,"sha256=",&s,&n) || n!=64 || from_hex(s,n,tmp.sha256) ||
        number(&c,"min_fw=",&tmp.min_fw) || number(&c,"max_fw=",&tmp.max_fw) ||
        (tmp.max_fw && tmp.min_fw>tmp.max_fw)) return -1;
    tmp.size=size;
    size_t signed_len=(size_t)(c.pos-(const char *)data);
    uint8_t sig[72], hash[32], point[65];
    if (line(&c,"signature=",&s,&n) || c.pos!=c.end || n%2 || n>sizeof(sig)*2 ||
        from_hex(s,n,sig)) return -1;
    br_sha256_context sc;
    br_sha256_init(&sc);
    br_sha256_update(&sc,data,signed_len);
    br_sha256_out(&sc,hash);
    memcpy(point,UPDATE_PUBLIC_KEY,sizeof(point));
    br_ec_public_key pk={BR_EC_secp256r1,point,sizeof(point)};
    if (!br_ecdsa_i31_vrfy_asn1(&br_ec_p256_m31,hash,sizeof(hash),&pk,sig,n/2)) return -1;
    *out=tmp;
    return 0;
}

int update_manifest_verify(const void *data, size_t len, update_manifest_t *out) {
    static const char prefix[]="PSStats-Connect\n";
    return verify_signed(data,len,out,prefix,sizeof(prefix)-1);
}

int update_receipt_verify(const void *data, size_t len, update_manifest_t *out) {
    static const char prefix[]="PSStats-Receipt-v1\n";
    return verify_signed(data,len,out,prefix,sizeof(prefix)-1);
}
