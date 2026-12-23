package require Itcl

itcl::class Base {
    public method run {}
    public method stop {}
}

itcl::class Derived {
    inherit Base
    public method go {}
}

itcl::body Base::run {} {
    stop
}

itcl::body Base::stop {} {
}

itcl::body Derived::go {} {
    run
}
