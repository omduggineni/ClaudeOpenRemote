#include <spawn.h>
#include <signal.h>
#include <fcntl.h>
#include <stdlib.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
static pid_t child = 0;
static void fwd(int s){ if (child > 0) kill(child, s); }
int main(void){
  signal(SIGTERM, fwd); signal(SIGINT, fwd);
  posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa);
  posix_spawn_file_actions_addopen(&fa, 1, "/Volumes/OmData/RemoteSessions/claude-remote/logs/launchagent.log", O_WRONLY|O_CREAT|O_APPEND, 0644);
  posix_spawn_file_actions_adddup2(&fa, 1, 2);
  char *argv[] = {"zsh", "/Volumes/OmData/RemoteSessions/claude-remote/run-bridge.sh", NULL};
  if (posix_spawn(&child, "/bin/zsh", &fa, NULL, argv, environ) != 0) return 127;
  int st; while (waitpid(child, &st, 0) < 0) {}
  return WIFEXITED(st) ? WEXITSTATUS(st) : 1;
}
