package provide tpkg_ens 1.0
namespace eval tpkg_ens {
  proc do_alpha {a {b 2}} {}
  proc do_beta {} {}
  namespace ensemble create -map {alpha ::tpkg_ens::do_alpha beta ::tpkg_ens::do_beta}
}
namespace eval tpkg_ens2 {
  proc one {x} {}
  proc two {} {}
  proc three {} {}
  namespace ensemble create -subcommands {one two}
}
namespace eval tpkg_ens3 {
  namespace export up down
  proc up {n} {}
  proc down {n {m 1}} {}
  proc hidden {} {}
  namespace ensemble create
}
