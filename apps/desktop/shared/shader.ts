// One full-screen triangle. Coordinates follow the source's top-to-bottom scan order.
// Only the screen pass flips the scan order. FFmpeg reads rows in upload order.
export const vertexShader = `#version 300 es
out vec2 uv;
uniform bool screen;
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  uv = vec2(p.x, screen ? 1.0 - p.y : p.y);
  gl_Position = vec4(2.0 * p - 1.0, 0.0, 1.0);
}`

// ClipMask has a base shape and up to four additional layers.
export const maxMaskLayers = 5
export const maxPenPoints = 64

export const fragmentShader = `#version 300 es
precision highp float;
precision highp sampler3D;
in vec2 uv;
out vec4 pixel;
uniform sampler2D source;
uniform sampler3D cube;
uniform float cubeSize;
uniform vec3 domainMin, domainMax;
uniform vec2 size;
uniform vec4 balance, tone, detail;
uniform vec4 compositeBackground;
uniform vec3 bands[7];
uniform vec4 curves[5];
uniform vec4 face;
uniform vec3 beauty;
uniform vec3 keyColor;
uniform vec2 keyRange;
uniform int mode;
uniform float time, strength;
uniform bool localGrade, cutoutMask;
uniform vec4 maskTransform;
uniform int maskLayerCount;
uniform ivec3 maskInfo[${maxMaskLayers}]; // shape, combine, pen edge count
uniform vec4 maskBox[${maxMaskLayers}];
uniform vec3 maskEdge[${maxMaskLayers}];
layout(std140) uniform PenPaths {
  vec4 penSegments[${maxMaskLayers * maxPenPoints}];
};

float hash(vec2 p) {
  vec3 v = fract(vec3(p.xyx) * vec3(.1031,.11369,.13787));
  v += dot(v, v.yzx + 19.19);
  return fract((v.x + v.y) * v.z);
}
float luminance(vec3 col) { return dot(col, vec3(.2126,.7152,.0722)); }
vec4 sampleAt(vec2 pos) {
  vec4 raw=texture(source, clamp(pos,0.,1.));
  // An adjustment grades the composited canvas, including the neighbors used for sharpening.
  if(mode==0 && compositeBackground.a>0.)
    return vec4(mix(compositeBackground.rgb,raw.rgb,raw.a),1.);
  return raw;
}

float penWeight(vec2 p, int layer) {
  vec4 bounds = maskBox[layer];
  if (any(lessThan(p, bounds.xy)) || any(greaterThan(p, bounds.zw))) return 0.;
  float feather = maskEdge[layer].y;
  bool inside = false;
  float edge = 2.;
  for (int i = 0; i < ${maxPenPoints}; i++) {
    if (i >= maskInfo[layer].z) break;
    vec4 segment = penSegments[layer * ${maxPenPoints} + i];
    vec2 prev = segment.xy, cur = segment.zw;
    if ((cur.y>p.y)!=(prev.y>p.y) && p.x<(prev.x-cur.x)*(p.y-cur.y)/(prev.y-cur.y)+cur.x) inside=!inside;
    if (feather > 0.) {
      vec2 side = cur-prev;
      float t = clamp(dot(p-prev,side)/max(dot(side,side),1e-10),0.,1.);
      edge = min(edge, distance(p,prev+t*side));
    }
  }
  return inside ? clamp(2.*edge/max(.001,feather),0.,1.) : 0.;
}

float evalSingleMask(vec2 p, int layer) {
  int mType = maskInfo[layer].x;
  if (mType == 6) return penWeight(p, layer);
  vec4 mBox = maskBox[layer];
  vec3 mEdge = maskEdge[layer];
  vec2 d = (p - mBox.xy) * 2.;
  float c = cos(mEdge.x), s = sin(mEdge.x);
  d = vec2((d.x*c + d.y*s)/mBox.w, d.y*c - d.x*s);
  vec2 a = abs(d);
  float dist = max(a.x,a.y);
  if (mType == 1) dist = length(d);
  if (mType == 2) dist = pow(dot(a*a,a*a),.25);
  if (mType == 3) dist = a.x+a.y;
  if (mType == 4) dist = .5+d.y*.5;
  if (mType == 5) dist = a.y;
  return clamp((mBox.z-dist)/max(.001,mEdge.y),0.,1.);
}

float maskAt(vec2 p) {
  if (maskLayerCount == 0) return 1.;
  p = p * maskTransform.xy + maskTransform.zw;
  float result = 0.;
  for (int i = 0; i < ${maxMaskLayers}; i++) {
    if (i >= maskLayerCount) break;
    float m = evalSingleMask(p, i);
    if (maskEdge[i].z > .5) m = 1. - m;
    int op = maskInfo[i].y;
    if (op == 0) result = max(result, m);
    else if (op == 1) result = result * (1. - m);
    else result = min(result, m);
  }
  return clamp(result, 0., 1.);
}

vec3 adjustBands(vec3 color) {
  float high=max(color.r,max(color.g,color.b)), low=min(color.r,min(color.g,color.b));
  float delta=high-low;
  float lum=(high+low)*.5;
  float sat=delta/max(.00001,1.-abs(2.*lum-1.));
  float hue=0.;
  if (delta>.00001) {
    if (high==color.r) hue=mod((color.g-color.b)/delta,6.);
    else if (high==color.g) hue=(color.b-color.r)/delta+2.;
    else hue=(color.r-color.g)/delta+4.;
  }
  int band=int(floor(hue))%6;
  vec3 change=bands[0]+mix(bands[1+band],bands[1+(band+1)%6],fract(hue))*smoothstep(.0,.14,sat);
  hue+=change.x/60.;
  sat=clamp(sat*(1.+change.y),0.,1.);
  lum=clamp(lum+change.z*.5,0.,1.);
  vec3 rgb=clamp(abs(mod(hue+vec3(0.,4.,2.),6.)-3.)-1.,0.,1.);
  return lum+(rgb-.5)*(1.-abs(2.*lum-1.))*sat;
}
float curve(float value, int channel) {
  float x=clamp(value,0.,1.)*4.;
  int i=min(int(x),3);
  return mix(curves[i][channel],curves[i+1][channel],x-float(i));
}
vec3 grade(vec3 col, vec2 p) {
  float l=luminance(col);
  col+=tone.x*smoothstep(.45,1.,l)*.65+tone.y*(1.-smoothstep(0.,.55,l))*.65;
  col=(col-.5)*balance.y+.5+balance.x;
  col=mix(vec3(luminance(col)),col,balance.z);
  col+=vec3(1.,.12,-1.)*balance.w*.45+vec3(.45,-.6,.45)*tone.z*.55;
  col=mix(col,vec3(.52),tone.w*.42);
  col=adjustBands(clamp(col,0.,1.));
  for(int i=0;i<3;i++) col[i]=curve(curve(col[i],0),i+1);
  if(cubeSize>1.) {
    vec3 coord=clamp((col-domainMin)/(domainMax-domainMin),0.,1.);
    col=texture(cube,(coord*(cubeSize-1.)+.5)/cubeSize).rgb;
  }
  if(detail.x>0.) {
    vec2 stepUV=1./size;
    vec3 soft=(sampleAt(p+vec2(stepUV.x,0.)).rgb+sampleAt(p-vec2(stepUV.x,0.)).rgb+
               sampleAt(p+vec2(0.,stepUV.y)).rgb+sampleAt(p-vec2(0.,stepUV.y)).rgb)*.25;
    col+=(sampleAt(p).rgb-soft)*detail.x*1.3;
  }
  col*=1.-detail.y*smoothstep(.15,.7,length(p-.5));
  col+=(hash(floor(p*size)+floor(time*24.))-.5)*detail.z*.22;
  return col;
}

vec4 basePass() {
  vec2 p=uv;
  float area=0.;
  if(face.z>0.) {
    vec2 d=(p-face.xy)/face.zw;
    area=1.-smoothstep(.33,.56,length(d));
    float jaw=exp(-pow(abs(d.y-.21)*4.7,2.))*(1.-smoothstep(.34,.69,abs(d.x)));
    p.x+=d.x*face.z*beauty.z*.23*jaw;
  }
  vec4 raw=sampleAt(p);
  vec3 col=raw.rgb;
  if(area>0.) {
    if(beauty.x>0.) {
      vec3 sum=col;
      float weight=1.;
      for(int i=0;i<16;i++) {
        float theta=float(i)*2.39996;
        vec2 offset=vec2(cos(theta),sin(theta))*sqrt(float(i)+1.)*.0052*face.zw;
        vec3 other=sampleAt(p+offset).rgb;
        vec3 dif=other-col;
        float a=exp(-dot(dif,dif)*25.);
        sum+=a*other;
        weight+=a;
      }
      float skin=smoothstep(.0,.10,col.r-col.b)*(1.-smoothstep(.28,.53,col.r-col.g));
      col=mix(col,sum/weight,area*beauty.x*(.35+.65*skin));
    }
    col+=area*beauty.y*(1.-col)*vec3(.32,.29,.27);
  }
  if(detail.w>.5) col=mix(col,grade(col,p),localGrade ? maskAt(uv) : 1.);
  if(keyRange.x>0.) raw.a*=smoothstep(keyRange.x,keyRange.x+max(.001,keyRange.y),distance(col,keyColor));
  return vec4(col,raw.a);
}
vec3 radialBlur(vec2 d, float amount) {
  vec3 accum=vec3(0.);
  for(int i=0;i<12;i++) accum+=sampleAt(uv-d*amount*float(i)/11.).rgb;
  return accum/12.;
}
float flakes(vec2 pos, float speed, float scale, bool stars) {
  vec2 tiled=(pos-vec2(.08*time*speed,time*speed)) * scale;
  vec2 cell=floor(tiled);
  vec2 offset=fract(tiled)-.2-.6*vec2(hash(cell),hash(cell+7.));
  float intensity=.45+.55*sin(hash(cell+3.)*53.+time*3.);
  float dotGlow=1.-smoothstep(.004,.035,length(offset));
  if(stars) dotGlow+=exp(-min(abs(offset.x),abs(offset.y))*200.-length(offset)*20.);
  return dotGlow*intensity;
}
void main() {
  if(mode==0) {
    pixel=basePass();
    if(cutoutMask) pixel.a*=maskAt(uv);
    return;
  }
  vec4 original=sampleAt(uv);
  vec4 result=original;
  vec2 d=uv-.5;
  float k=strength;
  vec2 aspect=vec2(size.x/size.y,1.);
  vec2 pos=d*aspect;
  if(mode==1) {
    vec3 glow=vec3(0.);
    for(int i=0;i<20;i++) {
      float theta=float(i)*2.39996;
      vec3 c=sampleAt(uv+vec2(cos(theta),sin(theta))*sqrt(float(i)+1.)*.005/aspect).rgb;
      glow+=c*smoothstep(.27,.85,luminance(c));
    }
    result.rgb+=glow*.07*k*(1.-result.rgb);
  } else if(mode==2) {
    vec2 offset=vec2(.018,.004)*k*(.8+.2*sin(time*4.));
    result.r=sampleAt(uv-offset).r;
    result.b=sampleAt(uv+offset).b;
  } else if(mode==3) {
    float leak=exp(-3.*length(vec2(pos.x+.5*aspect.x-.22*sin(time*1.7),pos.y-.4*cos(time*1.4))));
    result.rgb+=(1.-result.rgb)*vec3(1.,.47,.12)*leak*k*1.95;
  } else if(mode==4 || mode==5) {
    bool stars=mode==4;
    float v=flakes(pos,stars?-.023:.13,10.,stars)+flakes(pos+.2,stars?-.041:.21,17.,stars);
    result.rgb+=v*k*(stars?vec3(1.5,1.17,.7):vec3(1.));
  } else if(mode==6) {
    vec2 rain=vec2((pos.x+.25*pos.y)*120.,(pos.y-1.1*time)*6.);
    float v=hash(floor(rain));
    float drops=step(.64,v)*(1.-smoothstep(0.,.18,abs(fract(rain.x)-.5)))*pow(fract(rain.y),4.);
    result.rgb+=k*drops*.78;
  } else if(mode==7) {
    vec3 film=luminance(result.rgb)*vec3(1.12,.97,.74)+.075;
    float scratch=step(.998,hash(vec2(floor(uv.x*780.),floor(time*7.))));
    film+=.16*(hash(floor(uv*size)+floor(time*24.))-.5)+scratch*.28;
    result.rgb=mix(result.rgb,film*(1.-dot(d,d)),k);
  } else if(mode==8) {
    float shift=step(.92,hash(vec2(floor(uv.y*28.),floor(time*12.))))*.032;
    result=sampleAt(uv+vec2(shift*k,0.));
    result.rgb*=1.-k*.19*(.5+.5*cos(uv.y*1410.));
    result.r=sampleAt(uv+vec2(.006*k,0.)).r;
  } else if(mode==9 || mode==23) {
    vec2 cells=size/max(vec2(1.),vec2(k*min(size.x,size.y)*.085));
    result=sampleAt((floor(uv*cells)+.5)/cells);
  } else if(mode==10) {
    float angle=abs(mod(atan(pos.y,pos.x)+time*.16,1.570796)-.785398);
    result=mix(original,sampleAt(.5+vec2(cos(angle),sin(angle))*length(pos)/aspect),k);
  } else if(mode==11 || mode==26) {
    result=sampleAt(uv+d*sin(length(pos)*54.-time*7.)*k*.06);
  } else if(mode==12 || mode==22) {
    float a=mode==12 ? k*4.*exp(-5.*dot(pos,pos))*(.75+.25*sin(time*2.)) : k*2.4;
    result=sampleAt(.5+mat2(cos(a),-sin(a),sin(a),cos(a))*pos/aspect/(mode==22?1.+k*1.6:1.));
  } else if(mode==13) {
    vec2 delta=vec2(sin(43.*time)+.55*sin(27.*time),cos(32.*time)+.4*sin(69.*time));
    result=sampleAt(.5+d/(1.+k*.12)+delta*k*.027);
  } else if(mode==14) {
    result=sampleAt(.5+d/(1.+k*.24*pow(.5+.5*cos(time*12.566),6.)));
  } else if(mode==15) {
    result.rgb=radialBlur(d,k*.32);
  } else if(mode==16) {
    result=mix(original,sampleAt(fract(uv*2.)),k);
  } else if(mode==19) {
    float radius=mix(.5*length(aspect)+.01,-.01,k);
    result.a*=1.-smoothstep(radius-.01,radius+.01,length(pos));
  } else if(mode==20) {
    result.a*=smoothstep(k*1.1-.1,k*1.1,uv.x*.7+uv.y*.3);
  } else if(mode==21) {
    vec4 moving=vec4(0.);
    for(int i=0;i<10;i++) moving+=sampleAt(vec2(fract(uv.x+k*(.75+.025*float(i))),uv.y));
    result=moving*.1;
  } else if(mode==24) {
    result.rgb=mix(radialBlur(d,k*.62),vec3(1.),k*k);
  } else if(mode==25) {
    result.a*=smoothstep(k-.014,k+.014,fract(uv.y*10.));
  }
  if(mode>=21 && mode!=24 && mode!=25) result.a*=1.-k*k;
  if(cutoutMask) result.a*=maskAt(uv);
  pixel=result;
}`
