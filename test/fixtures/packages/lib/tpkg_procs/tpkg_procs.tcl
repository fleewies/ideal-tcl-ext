package provide tpkg_procs 2.0
namespace eval tpkg_procs {
  proc f {x {y "a b"} args} {}
  proc g {} {}
}
proc tpkg_procs_global {p {q 5}} {}
