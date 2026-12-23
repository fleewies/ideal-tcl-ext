package provide tpkg_oo 1.0
oo::class create tpkg_oo::Base {
  method hello {name {greeting hi}} {}
}
oo::class create tpkg_oo::Child {
  superclass tpkg_oo::Base
  constructor {a {b 2}} {set x 1}
  method run {x} {}
  method stop {} {}
}
