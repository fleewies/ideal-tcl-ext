package require Itcl
package provide tpkg_itcl 1.0
itcl::class tpkg_itcl::Base {
  variable name ""
  constructor {n} {set name $n}
  method hello {{greeting hi}} {return "$greeting $name"}
  method mixed {a {b 2} {c x} args} {}
}
itcl::class tpkg_itcl::Derived {
  inherit tpkg_itcl::Base
  constructor {p q} {Base::constructor $p} {}
  method extra {x} {return $x}
}
