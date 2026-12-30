#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

#ifndef __NR_landlock_create_ruleset
#define __NR_landlock_create_ruleset 444
#define __NR_landlock_add_rule 445
#define __NR_landlock_restrict_self 446
#endif

#ifndef __NR_io_uring_setup
#define __NR_io_uring_setup 425
#endif

#define FS_ABI1 ((1ULL << 13) - 1)
#define FS_REFER (1ULL << 13)
#define FS_TRUNCATE (1ULL << 14)
#define FS_IOCTL_DEV (1ULL << 15)
#define FS_FILE_RIGHTS                                                                             \
  (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_READ_FILE |     \
   FS_TRUNCATE | FS_IOCTL_DEV)
#define FS_RO (LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define FS_EXEC                                                                                    \
  (LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR)
#define SCOPE_ABSTRACT_UNIX_SOCKET (1ULL << 0)
#define SCOPE_SIGNAL (1ULL << 1)

#if defined(__x86_64__)
#define AUDIT_ARCH_NATIVE AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define AUDIT_ARCH_NATIVE AUDIT_ARCH_AARCH64
#else
#error "unsupported architecture"
#endif

struct pr_agent_landlock_ruleset_attr {
  uint64_t handled_access_fs;
  uint64_t handled_access_net;
  uint64_t scoped;
};

static int fail(const char *what) {
  fprintf(stderr, "pr-agent-landlock: %s: %s\n", what, strerror(errno));
  return 126;
}

static int add_path(int ruleset, const char *path, uint64_t rights, uint64_t handled_fs) {
  if (path == NULL || path[0] == '\0') {
    errno = EINVAL;
    return -1;
  }
  int fd = open(path, O_PATH | O_CLOEXEC);
  if (fd < 0) return -1;
  struct stat st;
  if (fstat(fd, &st) != 0) {
    int saved = errno;
    close(fd);
    errno = saved;
    return -1;
  }
  uint64_t allowed = rights & handled_fs;
  if (!S_ISDIR(st.st_mode)) allowed &= FS_FILE_RIGHTS;
  if (allowed == 0) {
    close(fd);
    errno = EINVAL;
    return -1;
  }
  struct landlock_path_beneath_attr attr = {.allowed_access = allowed, .parent_fd = fd};
  int rc = (int)syscall(__NR_landlock_add_rule, ruleset, LANDLOCK_RULE_PATH_BENEATH, &attr, 0);
  int saved = errno;
  close(fd);
  errno = saved;
  return rc;
}

static int install_seccomp_filter(void) {
  struct sock_filter filter[] = {
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AUDIT_ARCH_NATIVE, 1, 0),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
      BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, 0x40000000U, 8, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_ptrace, 7, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_process_vm_readv, 6, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_process_vm_writev, 5, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_io_uring_setup, 4, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socket, 1, 0),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, __NR_socketpair, 0, 3),
      BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
      BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 0, 1),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | EACCES),
      BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
  };
  struct sock_fprog prog = {
      .len = (unsigned short)(sizeof(filter) / sizeof(filter[0])),
      .filter = filter,
  };
  return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &prog);
}

int main(int argc, char **argv) {
  long abi = syscall(__NR_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
  if (abi < 1) {
    if (abi == 0) errno = ENOSYS;
    return fail("landlock unavailable");
  }

  struct pr_agent_landlock_ruleset_attr attr = {
      .handled_access_fs = FS_ABI1,
      .handled_access_net = 0,
      .scoped = 0,
  };
  size_t attr_size = sizeof(attr.handled_access_fs);
  if (abi >= 2) attr.handled_access_fs |= FS_REFER;
  if (abi >= 3) attr.handled_access_fs |= FS_TRUNCATE;
  if (abi >= 5) attr.handled_access_fs |= FS_IOCTL_DEV;
  if (abi >= 6) {
    attr.scoped = SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL;
    attr_size = sizeof(attr);
  }

  int ruleset = (int)syscall(__NR_landlock_create_ruleset, &attr, attr_size, 0);
  if (ruleset < 0) return fail("create_ruleset");

  int probe = argc == 2 && strcmp(argv[1], "--probe") == 0;
  int i = 1;
  while (!probe && i < argc && strcmp(argv[i], "--") != 0) {
    uint64_t rights = 0;
    if (strcmp(argv[i], "--ro") == 0) {
      rights = FS_RO;
    } else if (strcmp(argv[i], "--rw") == 0) {
      rights = attr.handled_access_fs;
    } else if (strcmp(argv[i], "--exec") == 0) {
      rights = FS_EXEC;
    } else {
      close(ruleset);
      errno = EINVAL;
      return fail(argv[i]);
    }
    if (i + 1 >= argc) {
      close(ruleset);
      errno = EINVAL;
      return fail(argv[i]);
    }
    if (add_path(ruleset, argv[i + 1], rights, attr.handled_access_fs) != 0) {
      int saved = errno;
      close(ruleset);
      errno = saved;
      return fail(argv[i + 1]);
    }
    i += 2;
  }

  if (!probe && (i >= argc || strcmp(argv[i], "--") != 0 || i + 1 >= argc)) {
    close(ruleset);
    errno = EINVAL;
    return fail("no command");
  }

  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    int saved = errno;
    close(ruleset);
    errno = saved;
    return fail("no_new_privs");
  }
  if (install_seccomp_filter() != 0) {
    int saved = errno;
    close(ruleset);
    errno = saved;
    return fail("seccomp");
  }
  if (syscall(__NR_landlock_restrict_self, ruleset, 0) != 0) {
    int saved = errno;
    close(ruleset);
    errno = saved;
    return fail("restrict_self");
  }
  close(ruleset);

  if (probe) return 0;

  execvp(argv[i + 1], argv + i + 1);
  return fail(argv[i + 1]);
}
